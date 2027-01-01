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

INTEGRATION_BRANCHES = ("main", "master", "develop")

def default_branch():
    """The branch origin's HEAD names; '' without one."""
    found = subprocess.run(["git", "--no-optional-locks", "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
                           capture_output=True)
    return os.fsdecode(found.stdout).strip().removeprefix("refs/remotes/origin/") if found.returncode == 0 else ""

def inspect(tip, target, merged_head, merge_commit, named_default):
    require(not any(k in os.environ for k in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
                                              "GIT_COMMON_DIR")), "Unset Git path overrides")
    root = Path(os.fsdecode(git("rev-parse", "--show-toplevel")[:-1])).resolve()
    os.chdir(root)
    records = git("worktree", "list", "--porcelain", "-z").split(b"\0\0")
    entries = {Path(os.fsdecode(r.split(b"\0")[0][9:])).resolve(): r.split(b"\0")
               for r in records if r}
    require(root in entries and root != next(iter(entries)), "Need a linked worktree")
    integration = {*INTEGRATION_BRANCHES, default_branch(), named_default or ""} - {""}
    require(target in integration, f"{target!r} is not an integration branch: {sorted(integration)}")
    main = next(iter(entries))
    checked_out = [n for n in integration if f"branch refs/heads/{n}".encode() in entries[main]]
    require(len(checked_out) == 1 and main != root,
            "Need a distinct main checkout: the primary checkout must be on an integration branch")
    main_branch = checked_out[0]
    require(main_branch == "main" or not any(b"branch refs/heads/main" in f for f in entries.values()),
            "Main must be the primary checkout, not a linked worktree")
    require(root not in main.parents, "Nested checkouts: this worktree contains the main checkout")
    if main in root.parents:
        # A worktree under the main checkout (<main>/.worktrees/<slug>) is fine only while main ignores
        # it: otherwise main's untracked inventory silently includes the folder about to be removed.
        require(subprocess.run(["git", "--no-optional-locks", "check-ignore", "-q", "--no-index", "--",
                                os.fsdecode(root.relative_to(main)) + "/"], cwd=main,
                               env=dict(os.environ, GIT_NO_REPLACE_OBJECTS="1")).returncode == 0,
                f"Nested checkout is not ignored by the main checkout: add {root.relative_to(main)} to its .gitignore or .git/info/exclude")
    for p in (root, main):
        require(p.is_dir() and not any(f.startswith((b"locked", b"prunable")) for f in entries[p]),
                f"Unavailable or locked checkout: {p}")
        require(Path(os.fsdecode(git("rev-parse", "--show-toplevel", cwd=p)[:-1])).resolve() == p,
                "Checkout mismatch")
        for name in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge",
                     "rebase-apply", "sequencer", "BISECT_START", "index.lock"):
            require(not (p / os.fsdecode(git("rev-parse", "--git-path", name, cwd=p)[:-1])).exists(),
                    f"Active operation: {p} {name}")
    ref = os.fsdecode(git("symbolic-ref", "HEAD")).removesuffix("\n")
    require(ref.startswith("refs/heads/"), "HEAD is not on a local branch")
    branch = ref[len("refs/heads/"):]
    require(branch not in integration and git("symbolic-ref", "HEAD", cwd=main)
            == f"refs/heads/{main_branch}\n".encode(), "Branch mismatch")
    head = git("rev-parse", "HEAD").decode().strip()

    def commit_id(value):
        return len(value) == len(head) and all(c in "0123456789abcdef" for c in value)

    require(merge_commit is None or merged_head is not None, "--merge-commit needs --merged-head")
    require(merged_head is None or merge_commit is not None, "--merged-head needs the merge commit: --merge-commit")
    for value in (tip, merged_head, merge_commit):
        require(value is None or commit_id(value), f"Not a full commit id: {value!r}")
    require(not git("status", "--porcelain=v1", "-uno", "--ignore-submodules=none"),
            "Tracked changes or dirty submodules")
    require(not any(x[:1].islower() or x.startswith(b"S ") for x in
                    git("ls-files", "-v", "-z").split(b"\0")), "Hidden index flags")
    require(not any(x.startswith(b"160000 ") for x in git("ls-files", "-s", "-z").split(b"\0")),
            "Inspect submodules separately")
    local = git("rev-parse", f"refs/heads/{main_branch}").decode().strip()
    remote = bool(git("remote").strip())
    if remote:
        require(tip, f"Supply --target-tip with the verified live {target} SHA")
    if target != main_branch:
        # No checkout follows the target: only its live tip (or, without a remote, the local branch) counts.
        # Without a remote the local branch is the only evidence of what the target holds.
        reached = tip if remote else git("rev-parse", "--verify", f"refs/heads/{target}").decode().strip()
        require(not tip or tip == reached, f"--target-tip is not the local {target}")
        if remote:
            names = git("remote").split()
            origin = os.fsdecode(b"origin" if b"origin" in names or len(names) != 1 else names[0])
            fetched = subprocess.run(["git", "--no-optional-locks", "rev-parse", "--verify", "--quiet",
                                      f"refs/remotes/{origin}/{target}"], capture_output=True)
            require(fetched.returncode == 0 and fetched.stdout.decode().strip() == tip,
                    f"--target-tip is not the {target} this repository has from {origin}: fetch {target}, then run this again")
        require(subprocess.run(["git", "--no-replace-objects", "cat-file", "-e", f"{reached}^{{commit}}"],
                               stderr=subprocess.DEVNULL).returncode == 0,
                f"The live {target} commit is not in this repository: fetch {target}, then run this again")
        targets = {reached}
    elif tip and local != tip:
        require(subprocess.run(["git", "--no-replace-objects", "cat-file", "-e", f"{tip}^{{commit}}"],
                               stderr=subprocess.DEVNULL).returncode == 0,
                f"The live {target} commit is not in this repository: fetch {target}, then run this again")
        def ancestor(a, b):
            code = subprocess.run(["git", "--no-replace-objects", "merge-base", "--is-ancestor", a, b]).returncode
            require(code in (0, 1), f"git could not compare local {main_branch} with the live {main_branch}")
            return code == 0
        if ancestor(local, tip):
            changed = {os.fsdecode(x) for x in git("diff", "--name-only", "-z", local, tip).split(b"\0") if x}
            ignored_in_main = paths("--others", "--ignored", "--exclude-standard", cwd=main)
            clash = sorted(changed & ignored_in_main)
            require(not clash, f"Local {main_branch} lags the live {main_branch}, but a fast-forward would overwrite ignored files in the main checkout: {clash[:5]}")
            require(False, f"Local {main_branch} lags the live {main_branch}: fast-forward the main checkout with git merge --ff-only, then run this again")
        require(False, f"Local {main_branch} is ahead of or has diverged from the live {main_branch}: stop and report it")
    else:
        targets = {local, tip or local}
    if merged_head is not None:
        # A squash or rebase merge: the forge's merged head must be this very tip.
        require(merged_head == head, f"{head} is not the head of the merged pull request ({merged_head}): "
                "the branch has commits it did not carry, or this is another pull request")
        # The target may have been reset since: it must still have what the merge left there.
        for reached in targets:
            require(subprocess.run(["git", "--no-replace-objects", "merge-base", "--is-ancestor",
                                                     merge_commit, reached], stderr=subprocess.DEVNULL).returncode == 0,
                    f"The merge commit of the pull request ({merge_commit}) is not proven to be in {reached}")
    else:
        for reached in targets:
            require(subprocess.run(["git", "--no-replace-objects", "merge-base", "--is-ancestor",
                                    head, reached]).returncode == 0, f"{head} not proven merged into {reached}")
    files = paths("--others", "--exclude-standard")
    ignored = paths("--others", "--ignored", "--exclude-standard")
    return dict(root=str(root), main=str(main), branch=branch, head=head, target=target,
                merged_head=merged_head, local_main=local, remote_main=tip, untracked=sorted(files), ignored=sorted(ignored))

def worktree_roots():
    """Every registered worktree folder, main's included."""
    return [Path(os.fsdecode(r.split(b"\0")[0][9:])).resolve()
            for r in git("worktree", "list", "--porcelain", "-z").split(b"\0\0") if r]

def open_dir(parent_fd, name, create, mode):
    """Open one folder without following a link; create it (owner-writable for now) when asked.
    Returns the descriptor and whether this call made the folder."""
    made = False
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent_fd)
            made = True
        except FileExistsError:
            pass
    return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd), made

def walk(base, parts, create, source_fds=None):
    """Pinned descriptors for base and every folder under it, and which of them this call made; the
    caller closes the descriptors. A folder that already exists must not give group or others more
    access than the folder it mirrors, since the file keeps its own mode."""
    fds, made = [os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)], []
    try:
        if source_fds:
            extra = stat.S_IMODE(os.fstat(fds[0]).st_mode) & ~stat.S_IMODE(os.fstat(source_fds[0]).st_mode) & 0o077
            require(not extra, "The main checkout gives group or others more access than this checkout")
        for index, part in enumerate(parts):
            wanted = stat.S_IMODE(os.fstat(source_fds[index + 1]).st_mode) if source_fds else 0o700
            fd, new = open_dir(fds[-1], part, create, wanted)
            fds.append(fd)
            made.append(new)
            if source_fds and not new:
                extra = stat.S_IMODE(os.fstat(fd).st_mode) & ~wanted & 0o077
                require(not extra, f"Destination folder {part!r} gives more access than the source folder")
    except BaseException:
        for fd in fds:
            os.close(fd)
        raise
    return fds, made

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
        # A worktree may live under main, so a path can lead into this worktree or a sibling.
        require(not any(w != main and (dst == w or w in dst.parents) for w in worktree_roots()),
                f"Destination is inside a worktree: {name!r}")
        for parent in src.parents:
            require(not parent.is_symlink() and not (main / parent).is_symlink(),
                    f"Symlink parent: {name!r}")
            if parent != Path("."):
                require(not os.path.lexists(parent / ".git") and
                        not os.path.lexists(main / parent / ".git"), "Nested repository")
        for parent in (main / p for p in reversed(src.parents) if p != Path(".")):
            require(not os.path.lexists(parent) or parent.is_dir(), f"Destination parent is not a folder: {name!r}")
        require(os.access(src.parent, os.W_OK | os.X_OK), f"Source folder is not writable: {str(src.parent)!r}")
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
        src_fds, _ = walk(root, src.parts[:-1], False)
        try:
            dst_fds, made = walk(main, src.parts[:-1], True, src_fds)
        except BaseException:
            for fd in src_fds:
                os.close(fd)
            raise
        stage = f".preserving-{secrets.token_hex(8)}"
        sfd, dfd = src_fds[-1], dst_fds[-1]
        leaf = src.name
        try:
            # 1. Link first: a refusal (no hard links, another device, a taken name) moves nothing.
            os.link(leaf, leaf, src_dir_fd=sfd, dst_dir_fd=dfd, follow_symlinks=False)
            # The file now has two names and the source is about to go: make it owner-only, so no
            # folder, group or ACL on the way to it can expose a file that was private before.
            dfile = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dfd)
            try:
                os.fchmod(dfile, stat.S_IMODE(os.fstat(dfile).st_mode) & 0o700)
            finally:
                os.close(dfile)
            linked = os.stat(leaf, dir_fd=dfd, follow_symlinks=False)
            require(stat.S_ISREG(linked.st_mode) and os.path.samestat(before, linked)
                    and before.st_mtime_ns == linked.st_mtime_ns and before.st_size == linked.st_size,
                    f"File changed while it was preserved: both copies are kept, {str(dst)!r} and {str(src)!r}")
            # 2. Take the source out of its name atomically into a fresh private folder, and remove it
            #    only if it is still the file that was linked, never a file that replaced it.
            try:
                os.mkdir(stage, 0o700, dir_fd=sfd)
                sdir = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=sfd)
            except OSError:
                undo_link(sfd, dfd, leaf, linked)
                raise
            try:
                try:
                    os.rename(leaf, "f", src_dir_fd=sfd, dst_dir_fd=sdir)
                except OSError:
                    undo_link(sfd, dfd, leaf, linked)
                    raise
                held = os.stat("f", dir_fd=sdir, follow_symlinks=False)
                if os.path.samestat(linked, held) and held.st_nlink >= 2 and same_at(dfd, leaf, held):
                    os.unlink("f", dir_fd=sdir)
                elif os.path.samestat(linked, held):
                    raise SystemExit(f"Stopped. The preserved copy {str(dst)!r} disappeared or was replaced: the file is kept at "
                                     f"{str(src.parent / stage / 'f')!r}.")
                else:  # something replaced the source: put it back, never over a name that was taken
                    try:
                        os.link("f", leaf, src_dir_fd=sdir, dst_dir_fd=sfd, follow_symlinks=False)
                        os.unlink("f", dir_fd=sdir)
                    except OSError as restore:
                        raise SystemExit(f"Stopped. A newer file is at {str(src.parent / stage / 'f')!r} ({restore}); "
                                         f"the preserved copy is {str(dst)!r}. Inspect both.")
                    raise SystemExit(f"Stopped. {str(src)!r} was replaced while it was preserved: the new file is back in place, "
                                     f"the preserved copy of the old one is {str(dst)!r}.")
            finally:
                os.close(sdir)
            print(json.dumps({"preserved": str(dst)}), flush=True)
            try:
                os.rmdir(stage, dir_fd=sfd)
            except OSError as left:
                print(json.dumps({"warning": f"{stage} was left in {src.parent}: {left}"}), flush=True)
        finally:
            for fd in src_fds + dst_fds:
                os.close(fd)

def undo_link(sfd, dfd, leaf, linked):
    """After a failure before the source was moved: drop the new destination name, only if it is still the linked file."""
    try:
        if os.path.samestat(linked, os.stat(leaf, dir_fd=dfd, follow_symlinks=False)):
            os.unlink(leaf, dir_fd=dfd)
    except OSError:
        pass

def same_at(dir_fd, name, other):
    """Is `name` still the very file `other` describes?"""
    try:
        return os.path.samestat(other, os.stat(name, dir_fd=dir_fd, follow_symlinks=False))
    except FileNotFoundError:
        return False

def exists_at(dir_fd, name):
    try:
        os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        return True
    except FileNotFoundError:
        return False

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--target", default="main", help="the integration branch the work was merged into")
parser.add_argument("--default-branch", help="the remote's default branch, verified on the remote, when origin/HEAD does not name it")
parser.add_argument("--main-tip", "--target-tip", dest="main_tip", help="the live tip of --target on the remote")
parser.add_argument("--merged-head", help="head SHA of the merged pull request, for a squash or rebase merge")
parser.add_argument("--merge-commit", help="the merged pull request's merge commit SHA; required with --merged-head")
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
    info = inspect(args.main_tip, args.target, args.merged_head, args.merge_commit, args.default_branch)
    print(json.dumps(info,indent=2),flush=True)
    if selected:
        move(info,selected)
except (OSError,subprocess.CalledProcessError) as error:
    sys.exit(f"Stopped. Recheck both paths before continuing. {error}")
