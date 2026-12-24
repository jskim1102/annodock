"""Linux restrictions installed before the isolated worker opens a model."""

import ctypes as c
import errno
import os
from pathlib import Path
import site
import sysconfig


def _restrict_files(source: Path, outputs: list[Path], packages: tuple[Path, ...]):
    # Linux UAPI: landlock.h and asm-generic/unistd.h. ABI 3 adds truncate.
    if os.uname().machine not in {"x86_64", "aarch64"}:
        raise OSError("unsupported worker architecture")
    create, add, restrict = 444, 445, 446
    libc = c.CDLL(None, use_errno=True)
    if libc.syscall(create, 0, 0, 1) < 3:
        raise OSError("Landlock ABI 3 required")

    class PathRule(c.Structure):
        _pack_ = 1
        _fields_ = [("allowed", c.c_uint64), ("parent_fd", c.c_int)]

    read, write, listing, truncate = 4, 2, 8, 1 << 14
    handled = c.c_uint64((1 << 15) - 1)
    rules = libc.syscall(create, c.byref(handled), c.sizeof(handled), 0)
    if rules < 0:
        raise OSError(c.get_errno(), "Landlock ruleset")
    try:
        def permit(path, access):
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
            try:
                if libc.syscall(add, rules, 1, c.byref(PathRule(access, fd)), 0):
                    raise OSError(c.get_errno(), "Landlock path")
            finally:
                os.close(fd)

        # Torch lazily imports Python modules and reads its installed model YAML.
        for root in {sysconfig.get_path("stdlib"), *site.getsitepackages(), *packages}:
            if Path(root).is_dir():
                permit(root, read | listing)
        permit(source, read)
        for path in outputs:
            permit(path, read | write | truncate)
        if libc.prctl(38, 1, 0, 0, 0) or libc.syscall(restrict, rules, 0):
            raise OSError(c.get_errno(), "Landlock restrict")
    finally:
        os.close(rules)


def _restrict_syscalls(lib):
    # Allow only local computation and file I/O mediated by Landlock. In particular,
    # no sockets, process creation, exec, ptrace, mount or io_uring operations.
    lib.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(lib.seccomp_init(0x00050000 | errno.EPERM))  # SCMP_ACT_ERRNO
    if not ctx:
        raise OSError("seccomp_init")
    calls = """
        read readv pread64 write writev pwrite64 close lseek fstat stat lstat newfstatat statx
        open openat getdents64 readlink readlinkat fcntl dup dup2 dup3 access faccessat
        mmap mprotect madvise munmap mremap brk futex sched_yield sched_getaffinity
        gettid getpid getuid geteuid getgid getegid getrandom uname sysinfo
        clock_gettime clock_nanosleep nanosleep gettimeofday time getrusage times
        rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack getcwd
        exit exit_group restart_syscall
    """
    try:
        if lib.seccomp_attr_set(ctx, 4, 1):  # SCMP_FLTATR_CTL_TSYNC
            raise OSError("seccomp thread synchronization")
        for call in calls.split():
            number = lib.seccomp_syscall_resolve_name(call.encode())
            if number >= 0 and lib.seccomp_rule_add(ctx, 0x7fff0000, number, 0):
                raise OSError("seccomp rule")
        if lib.seccomp_load(ctx):
            raise OSError("seccomp_load")
    finally:
        lib.seccomp_release(ctx)


def isolate(source: Path, outputs: list[Path], packages: tuple[Path, ...] = ()):
    if len(os.listdir("/proc/self/task")) != 1:
        raise OSError("worker must start single threaded")
    # Load the shared library before restricting reads outside Python.
    lib = c.CDLL("libseccomp.so.2")
    _restrict_files(source, outputs, packages)
    _restrict_syscalls(lib)
