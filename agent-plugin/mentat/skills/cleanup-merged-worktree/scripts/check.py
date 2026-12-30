"""Inspect the current linked checkout. Move only explicitly selected regular files."""
import argparse
import json
import os
from pathlib import Path
import secrets
import stat
import subprocess
import sys

def require(condition, reason):
    if not condition:
        raise SystemExit(reason)

def git(*args, cwd=None):
    return subprocess.check_output(["git", "--no-optional-locks", *args], cwd=cwd,
                                   env=dict(os.environ, GIT_NO_REPLACE_OBJECTS="1"))

def paths(*args, cwd=None):
    return {os.fsdecode(p) for p in git("ls-files", "-z", *args, cwd=cwd).split(b"\0") if p}

def inspect(tip):
    require(not any(k in os.environ for k in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
                                              "GIT_COMMON_DIR")), "Unset Git path overrides")
    root = Path(os.fsdecode(git("rev-parse", "--show-toplevel")[:-1])).resolve()
    os.chdir(root)
    records = git("worktree", "list", "--porcelain", "-z").split(b"\0\0")
    entries = {Path(os.fsdecode(r.split(b"\0")[0][9:])).resolve(): r.split(b"\0")
               for r in records if r}
    require(root in entries and root != next(iter(entries)), "Need a linked worktree")
    mains = [p for p, fields in entries.items() if b"branch refs/heads/main" in fields]
    require(len(mains) == 1 and mains[0] != root, "Need a distinct main checkout")
    main = mains[0]
    require(main == next(iter(entries)), "Main must be the primary checkout, not a linked worktree")
    require(root not in main.parents and main not in root.parents, "Nested checkouts")
    for p in (root, main):
        require(p.is_dir() and not any(f.startswith((b"locked", b"prunable")) for f in entries[p]),
                f"Unavailable or locked checkout: {p}")
        require(Path(os.fsdecode(git("rev-parse", "--show-toplevel", cwd=p)[:-1])).resolve() == p,
                "Checkout mismatch")
        for name in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge",
                     "rebase-apply", "sequencer", "BISECT_START", "index.lock"):
            require(not (p / os.fsdecode(git("rev-parse", "--git-path", name, cwd=p)[:-1])).exists(),
                    f"Active operation: {p} {name}")
    ref = git("symbolic-ref", "HEAD").decode().strip()
    require(ref.startswith("refs/heads/"), "HEAD is not on a local branch")
    branch = ref[len("refs/heads/"):]
    require(branch != "main" and git("symbolic-ref", "HEAD", cwd=main) == b"refs/heads/main\n",
            "Branch mismatch")
    head = git("rev-parse", "HEAD").decode().strip()
    require(not git("status", "--porcelain=v1", "-uno", "--ignore-submodules=none"),
            "Tracked changes or dirty submodules")
    require(not any(x[:1].islower() or x.startswith(b"S ") for x in
                    git("ls-files", "-v", "-z").split(b"\0")), "Hidden index flags")
    require(not any(x.startswith(b"160000 ") for x in git("ls-files", "-s", "-z").split(b"\0")),
            "Inspect submodules separately")
    local = git("rev-parse", "refs/heads/main").decode().strip()
    if git("remote").strip():
        require(tip and len(tip) == len(head) and all(c in "0123456789abcdef" for c in tip),
                "Supply --main-tip with the verified live main SHA")
    if tip:
        require(local == tip, "Local main is not at the live main: fast-forward the main checkout with git merge --ff-only, then run this again")
    for target in {local, tip or local}:
        require(subprocess.run(["git", "--no-replace-objects", "merge-base", "--is-ancestor",
                                head, target]).returncode == 0, f"{head} not proven merged into {target}")
    files = paths("--others", "--exclude-standard")
    ignored = paths("--others", "--ignored", "--exclude-standard")
    return dict(root=str(root), main=str(main), branch=branch, head=head, local_main=local,
                remote_main=tip, untracked=sorted(files), ignored=sorted(ignored))

def open_dir(parent_fd, name, create, mode=0o700):
    """Open one directory component without following a link, creating it (with `mode`) when asked."""
    if create:
        try:
            os.mkdir(name, mode, dir_fd=parent_fd)
        except FileExistsError:
            pass
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)

def walk(base, parts, create, modes=None):
    """Pinned descriptors for base and every folder under it; the caller closes them.
    A folder created here gets the mode of the folder it mirrors, never a wider one."""
    fds = [os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)]
    try:
        for index, part in enumerate(parts):
            fds.append(open_dir(fds[-1], part, create, modes[index] if modes else 0o700))
    except BaseException:
        for fd in fds:
            os.close(fd)
        raise
    return fds

def move(info, names):
    require(hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_DIRECTORY") and os.link in os.supports_dir_fd
            and os.link in os.supports_follow_symlinks, "This platform cannot move files safely")
    root, main = Path(info["root"]), Path(info["main"])
    tracked = paths(cwd=main)
    tracked.update(os.fsdecode(x) for x in git("ls-tree", "-rz", "--name-only", "HEAD",
                                               cwd=main).split(b"\0") if x)
    available = set(info["untracked"] + info["ignored"])
    todo = []
    for name in dict.fromkeys(names):
        src = Path(name)
        require(name in available and not src.is_absolute() and ".." not in src.parts
                and ".git" not in src.parts, f"Unexpected path: {name!r}")
        dst = main / src
        for parent in src.parents:
            require(not parent.is_symlink() and not (main / parent).is_symlink(),
                    f"Symlink parent: {name!r}")
            if parent != Path("."):
                require(not os.path.lexists(parent / ".git") and
                        not os.path.lexists(main / parent / ".git"), "Nested repository")
        for parent in (main / p for p in reversed(src.parents) if p != Path(".")):
            require(not os.path.lexists(parent) or parent.is_dir(), f"Destination parent is not a folder: {name!r}")
        require(src.is_file() and not src.is_symlink() and src.stat().st_nlink == 1,
                f"Unsupported file: {name!r}")
        require(not os.path.lexists(dst) and not any(str(p) in tracked for p in (src,*src.parents))
                and not any(t.startswith(name + "/") for t in tracked),
                f"Destination collision: {name!r}")
        todo.append((src, dst, src.lstat()))
    for src, dst, before in todo:
        # Every folder is opened without following links and pinned, so a folder swapped for a link
        # after the checks above is refused, and the link, the check and the removal all act on the
        # pinned folders. The source is first renamed to a private name (atomic): what is then
        # removed is exactly what was linked and checked, never a file that replaced it.
        src_fds = walk(root, src.parts[:-1], False)
        try:
            dst_fds = walk(main, src.parts[:-1], True, [stat.S_IMODE(os.fstat(fd).st_mode) for fd in src_fds[1:]])
        except BaseException:
            for fd in src_fds:
                os.close(fd)
            raise
        stage = f".preserving-{secrets.token_hex(8)}"
        sfd, dfd = src_fds[-1], dst_fds[-1]
        leaf = src.name
        staged = None
        try:
            # An empty private folder of a fresh name (mkdir never reuses one), so the rename below
            # cannot replace anything, and no name is longer than the file's own.
            os.mkdir(stage, 0o700, dir_fd=sfd)
            sdir = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=sfd)
            try:
                os.rename(leaf, "f", src_dir_fd=sfd, dst_dir_fd=sdir)
                staged = True
                caught = os.stat("f", dir_fd=sdir, follow_symlinks=False)
                require(stat.S_ISREG(caught.st_mode) and os.path.samestat(before, caught)
                        and before.st_mtime_ns == caught.st_mtime_ns and before.st_size == caught.st_size,
                        "File changed during the move")
                os.link("f", leaf, src_dir_fd=sdir, dst_dir_fd=dfd, follow_symlinks=False)
                require(os.path.samestat(caught, os.stat(leaf, dir_fd=dfd, follow_symlinks=False)),
                        "Destination is not the file that was checked")
                os.unlink("f", dir_fd=sdir)
                staged = False
            except BaseException as error:
                if staged:
                    try:  # link the file back: an existing name raises, so nothing is ever replaced
                        os.link("f", leaf, src_dir_fd=sdir, dst_dir_fd=sfd, follow_symlinks=False)
                        os.unlink("f", dir_fd=sdir)
                        staged = False
                    except BaseException as restore:
                        raise SystemExit(f"Stopped. The file is NOT at {str(src)!r}: it is at {str(src.parent / stage / 'f')!r} "
                                         f"(restore failed: {restore}; first error: {error}). Inspect both paths.")
                try:
                    os.rmdir(stage, dir_fd=sfd)
                except OSError:
                    pass
                raise
            finally:
                os.close(sdir)
            os.rmdir(stage, dir_fd=sfd)
            print(json.dumps({"preserved": str(dst)}), flush=True)
        finally:
            for fd in src_fds + dst_fds:
                os.close(fd)

def exists_at(dir_fd, name):
    try:
        os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        return True
    except FileNotFoundError:
        return False

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--main-tip")
parser.add_argument("--move", nargs="*", metavar="PATH",
                    help="regular files to preserve; put names that start with '-' after a lone --")
argv = sys.argv[1:]
literal = []
if "--" in argv:
    cut = argv.index("--")
    argv, literal = argv[:cut], argv[cut + 1:]
args = parser.parse_args(argv)
selected = None if args.move is None else args.move + literal
require(selected is None or selected, "--move needs at least one path")
require(not literal or args.move is not None, "Paths after -- need --move")
try:
    info = inspect(args.main_tip)
    print(json.dumps(info,indent=2),flush=True)
    if selected:
        move(info,selected)
except (OSError,subprocess.CalledProcessError) as error:
    sys.exit(f"Stopped. Recheck both paths before continuing. {error}")
