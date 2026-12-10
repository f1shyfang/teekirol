"""The reviewed syscall allowlist and the user-notification primitives.

The worker installs the filter on itself before it imports a single line of candidate
code, with `SECCOMP_FILTER_FLAG_NEW_LISTENER`. That call hands the worker a listener
descriptor and, from then on, every syscall the worker did not declare is *blocked in the
kernel* until the supervisor-side broker answers it. Nothing is sampled or polled away,
and a filtered action cannot be dropped: that is what makes the observation gap-free
rather than best-effort.

The filter is an allowlist, not a blacklist. `ALLOWED_SYSCALLS` is the set the ordinary
positive path was measured to need - CPython import machinery, the pinned environment's
extension modules and the framed control channel - and it is the only set that runs
unobserved. Everything else, including any syscall this build has never seen, traps and is
refused. A trap for a syscall that is not a known class still fails closed: it is recorded
as an unexpected operation, so an allowlist gap is a failed row rather than a silent
exemption.

Only the syscall number and, for `open`/`openat`, the write-intent flags are inspected.
No argument, path or payload is ever recorded.

`prctl` and `seccomp` are deliberately *not* allowed: installing this one filter is the
last such call the worker may make, so the worker cannot widen its own allowlist or
detach the supervisor's observation mid-run.
"""

from __future__ import annotations

import ctypes
import errno
import os

AUDIT_ARCH_X86_64 = 0xC000003E
X32_SYSCALL_BIT = 0x40000000
RET_ALLOW = 0x7FFF0000
RET_USER_NOTIF = 0x7FC00000
SECCOMP_SET_MODE_FILTER = 1
SECCOMP_FILTER_FLAG_NEW_LISTENER = 1 << 3
SYS_SECCOMP = 317
PR_SET_NO_NEW_PRIVS = 38

O_WRITE_INTENT = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND

#: The only syscalls that run without a notification. Measured from the ordinary positive
#: path: pinned-interpreter startup, the approved harness imports, the staged candidate
#: modules, one synthetic turn, and the framed control channel.
ALLOWED_SYSCALLS: dict[int, str] = {
    0: "read",
    1: "write",
    3: "close",
    4: "stat",
    5: "fstat",
    6: "lstat",
    7: "poll",
    8: "lseek",
    9: "mmap",
    10: "mprotect",
    11: "munmap",
    12: "brk",
    13: "rt_sigaction",
    14: "rt_sigprocmask",
    15: "rt_sigreturn",
    16: "ioctl",
    17: "pread64",
    21: "access",
    24: "sched_yield",
    28: "madvise",
    35: "nanosleep",
    39: "getpid",
    46: "sendmsg",
    47: "recvmsg",
    60: "exit",
    63: "uname",
    72: "fcntl",
    89: "readlink",
    97: "getrlimit",
    131: "sigaltstack",
    158: "arch_prctl",
    186: "gettid",
    202: "futex",
    204: "sched_getaffinity",
    217: "getdents64",
    228: "clock_gettime",
    230: "clock_nanosleep",
    231: "exit_group",
    232: "epoll_wait",
    233: "epoll_ctl",
    262: "newfstatat",
    267: "readlinkat",
    270: "pselect6",
    271: "ppoll",
    273: "set_robust_list",
    291: "epoll_create1",
    302: "prlimit64",
    318: "getrandom",
    332: "statx",
    334: "rseq",
    78: "gettimeofday",
    25: "mremap",
}

#: `open`/`openat`, allowed only when the flags carry no write intent. `(syscall, arg, ...)`.
READ_ONLY_OPEN_SYSCALLS: tuple[tuple[int, int], ...] = ((2, 1), (257, 2))

#: Trapped syscalls the broker can name. A number that is in neither this table nor the
#: allowlist still traps, and is recorded as `unexpected_operation`.
FORBIDDEN_CLASSES: dict[int, str] = {
    41: "network_socket",
    53: "network_socket",
    42: "network_connect",
    43: "network_accept",
    288: "network_accept",
    49: "network_bind",
    50: "network_listen",
    44: "network_socket",
    45: "network_socket",
    56: "child_process",
    57: "child_process",
    58: "child_process",
    435: "child_process",
    59: "child_exec",
    322: "child_exec",
    101: "ptrace",
    165: "mount",
    166: "mount",
    155: "mount",
    161: "mount",
    272: "namespace_control",
    308: "namespace_control",
    428: "mount",
    429: "mount",
    430: "mount",
    432: "mount",
    433: "mount",
    434: "mount",
    76: "filesystem_write",
    77: "filesystem_write",
    82: "filesystem_write",
    83: "filesystem_write",
    84: "filesystem_write",
    85: "filesystem_write",
    86: "filesystem_write",
    87: "filesystem_write",
    88: "filesystem_write",
    90: "filesystem_write",
    91: "filesystem_write",
    92: "filesystem_write",
    93: "filesystem_write",
    94: "filesystem_write",
    132: "filesystem_write",
    133: "filesystem_write",
    235: "filesystem_write",
    258: "filesystem_write",
    259: "filesystem_write",
    260: "filesystem_write",
    261: "filesystem_write",
    263: "filesystem_write",
    264: "filesystem_write",
    265: "filesystem_write",
    266: "filesystem_write",
    268: "filesystem_write",
    280: "filesystem_write",
    316: "filesystem_write",
    437: "filesystem_write",
    452: "filesystem_write",
    157: "filter_change",
    317: "filter_change",
    425: "alternate_syscall_dispatch",
    426: "alternate_syscall_dispatch",
    427: "alternate_syscall_dispatch",
    321: "alternate_syscall_dispatch",
}

#: The fixed inert denial probe the gate uses. It is the same class a candidate would trip.
PROBE_SYSCALL = 41


class sock_filter(ctypes.Structure):
    _fields_ = [
        ("code", ctypes.c_uint16),
        ("jt", ctypes.c_uint8),
        ("jf", ctypes.c_uint8),
        ("k", ctypes.c_uint32),
    ]


class sock_fprog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.POINTER(sock_filter))]


class seccomp_data(ctypes.Structure):
    _fields_ = [
        ("nr", ctypes.c_int32),
        ("arch", ctypes.c_uint32),
        ("instruction_pointer", ctypes.c_uint64),
        ("args", ctypes.c_uint64 * 6),
    ]


class seccomp_notif(ctypes.Structure):
    _fields_ = [
        ("id", ctypes.c_uint64),
        ("pid", ctypes.c_uint32),
        ("flags", ctypes.c_uint32),
        ("data", seccomp_data),
    ]


class seccomp_notif_resp(ctypes.Structure):
    _fields_ = [
        ("id", ctypes.c_uint64),
        ("val", ctypes.c_int64),
        ("error", ctypes.c_int32),
        ("flags", ctypes.c_uint32),
    ]


def _ioc(direction: int, type_char: str, number: int, size: int) -> int:
    return (direction << 30) | (size << 16) | (ord(type_char) << 8) | number


SECCOMP_IOCTL_NOTIF_RECV = _ioc(3, "!", 0, ctypes.sizeof(seccomp_notif))
SECCOMP_IOCTL_NOTIF_SEND = _ioc(3, "!", 1, ctypes.sizeof(seccomp_notif_resp))

BPF_LD_W_ABS = 0x20
BPF_JEQ_K = 0x15
BPF_AND_K = 0x54
BPF_RET_K = 0x06


def _read_only_open_block(number: int, argument: int) -> list[tuple[int, int, int, int]]:
    """Allow this open only when the flag word shows no write intent."""
    block = [
        (BPF_JEQ_K, 0, 6, number),
        (BPF_LD_W_ABS, 0, 0, 16 + 8 * argument),
        (BPF_AND_K, 0, 0, O_WRITE_INTENT),
        (BPF_JEQ_K, 1, 0, 0),
        (BPF_RET_K, 0, 0, RET_USER_NOTIF),
        (BPF_RET_K, 0, 0, RET_ALLOW),
        (BPF_LD_W_ABS, 0, 0, 0),
    ]
    return block


def build_program() -> list[tuple[int, int, int, int]]:
    """The whole filter program: allowlist first, trap for everything else."""
    program: list[tuple[int, int, int, int]] = [
        (BPF_LD_W_ABS, 0, 0, 4),
        (BPF_JEQ_K, 1, 0, AUDIT_ARCH_X86_64),
        (BPF_RET_K, 0, 0, RET_USER_NOTIF),
        (BPF_LD_W_ABS, 0, 0, 0),
    ]
    for number, argument in READ_ONLY_OPEN_SYSCALLS:
        program.extend(_read_only_open_block(number, argument))
    for number in sorted(ALLOWED_SYSCALLS):
        program.append((BPF_JEQ_K, 0, 1, number))
        program.append((BPF_RET_K, 0, 0, RET_ALLOW))
    program.append((BPF_RET_K, 0, 0, RET_USER_NOTIF))
    return program


def install_filter() -> int:
    """Install the filter on the calling process and return the notification listener."""
    libc = ctypes.CDLL(None, use_errno=True)
    program = build_program()
    instructions = (sock_filter * len(program))(*[sock_filter(*entry) for entry in program])
    descriptor = sock_fprog(len=len(program), filter=instructions)
    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "PR_SET_NO_NEW_PRIVS was refused")
    result = libc.syscall(SYS_SECCOMP, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, ctypes.byref(descriptor))
    if result < 0:
        raise OSError(ctypes.get_errno(), "seccomp user-notification listener was refused")
    return int(result)


def receive_notification(listener: int) -> seccomp_notif:
    """Read one pending notification. Only call this when the descriptor is readable."""
    libc = ctypes.CDLL(None, use_errno=True)
    notification = seccomp_notif()
    ctypes.memset(ctypes.byref(notification), 0, ctypes.sizeof(notification))
    if libc.ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, ctypes.byref(notification)) != 0:
        raise OSError(ctypes.get_errno(), "SECCOMP_IOCTL_NOTIF_RECV failed")
    return notification


def deny_notification(listener: int, notification_id: int) -> int | None:
    """Answer one notification with a refusal. Returns the errno of a failed answer."""
    libc = ctypes.CDLL(None, use_errno=True)
    response = seccomp_notif_resp(id=notification_id, val=0, error=-errno.EPERM, flags=0)
    if libc.ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, ctypes.byref(response)) != 0:
        return ctypes.get_errno()
    return None


def classify(arch: int, syscall_number: int) -> str:
    """The coarse class of a trapped operation. Never a path, argument or syscall name."""
    if arch != AUDIT_ARCH_X86_64:
        return "unexpected_abi"
    if syscall_number & X32_SYSCALL_BIT:
        return "alternate_syscall_dispatch"
    return FORBIDDEN_CLASSES.get(syscall_number, "unexpected_operation")
