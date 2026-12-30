"""Inspect the current linked checkout. Move only explicitly selected regular files."""
import argparse
import json
import os
from pathlib import Path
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
    branch = git("symbolic-ref", "--short", "HEAD").decode().strip()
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
    for target in {local, tip or local}:
        require(subprocess.run(["git", "--no-replace-objects", "merge-base", "--is-ancestor",
                                head, target]).returncode == 0, f"{head} not proven merged into {target}")
    files = paths("--others", "--exclude-standard")
    ignored = paths("--others", "--ignored", "--exclude-standard")
    return dict(root=str(root), main=str(main), branch=branch, head=head, local_main=local,
                remote_main=tip, untracked=sorted(files), ignored=sorted(ignored))

def move(info, names):
    main = Path(info["main"])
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
        require(src.is_file() and not src.is_symlink() and src.stat().st_nlink == 1,
                f"Unsupported file: {name!r}")
        require(not os.path.lexists(dst) and not any(str(p) in tracked for p in (src,*src.parents))
                and not any(t.startswith(name + "/") for t in tracked),
                f"Destination collision: {name!r}")
        todo.append((src,dst,src.stat()))
    for src,dst,before in todo:
        dst.parent.mkdir(parents=True,exist_ok=True)
        # Atomic no-clobber creation. Cross-device links fail with the source intact.
        os.link(src,dst,follow_symlinks=False)
        now = src.lstat()
        require(stat.S_ISREG(now.st_mode) and os.path.samestat(before, now)
                and os.path.samestat(now,dst.lstat()) and before.st_mtime_ns == now.st_mtime_ns
                and before.st_size == now.st_size, "File changed, inspect both copies")
        src.unlink()
        print(json.dumps({"preserved":str(dst)}),flush=True)

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--main-tip")
parser.add_argument("--move", nargs="+", metavar="PATH")
args = parser.parse_args()
try:
    info = inspect(args.main_tip)
    print(json.dumps(info,indent=2),flush=True)
    if args.move:
        move(info,args.move)
except (OSError,subprocess.CalledProcessError) as error:
    sys.exit(f"Stopped. Recheck both paths before continuing. {error}")
