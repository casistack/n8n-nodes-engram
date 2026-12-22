"""plan075 R50 PRIVATE LAB (candidate22a): identity-verified termination of a journal session whose relay thread DIED
without publishing CLOSED/EXITED. Run by journal-session.js on that path only (never on the normal path).

argv: <parent pid> <nonce> <published pid or -1> <published start time or -1>

Never signals a bare PID. Every candidate is opened as a pidfd FIRST and its identity re-verified AFTER opening:
  * parent pid == <parent pid> (the Engram process; threads share it), and
  * kernel start time == the value the relay read before its loop could reap the child (published case), or the same
    start time seen at scan time for a process whose exec argv contains the exact per-session nonce (nonce case).
A pidfd pins one process: if the PID was reaped and reused between scan/open and verification, the verification fails
(the original is then already dead) and the signal can only reach the verified process. SIGKILL is sent with
pidfd_send_signal; exit is CONFIRMED by polling the pidfd (readable once the process has exited, i.e. after its files
and locks were released). The wait has no upper bound (as spawnSync after its kill).
When no PID was published, children of the parent with an EMPTY cmdline (already past exit_mm, possibly still releasing
files) are also waited for (never signalled), so a dying session cannot be mistaken for a finished one.

Exit 0 + JSON {"confirmed": true, ...}: every candidate is confirmed exited (or none existed).
Exit 3: unsupported (no /proc, os.pidfd_open, signal.pidfd_send_signal or kernel pidfd) -> caller FAILS CLOSED.
Exit 2: usage."""
import errno
import json
import os
import select
import signal
import sys


def stat(pid):
    with open('/proc/%d/stat' % pid, 'rb') as f:
        s = f.read()
    rest = s[s.rindex(b')') + 2:].split()
    return rest[0].decode('ascii'), int(rest[1]), int(rest[19])  # state (3), ppid (4), starttime (22)


def cmdline(pid):
    with open('/proc/%d/cmdline' % pid, 'rb') as f:
        return f.read()


def main(argv):
    if len(argv) != 5:
        return 2
    try:
        parent, pub_pid, pub_start = int(argv[1]), int(argv[3]), int(argv[4])
    except ValueError:
        return 2
    nonce = argv[2].encode('ascii')
    if not nonce.startswith(b'engram-journal-session-') or len(nonce) != 55:
        return 2
    if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal') or not os.path.exists('/proc/self/stat'):
        return 3
    cands = {}
    if pub_pid > 0 and pub_start >= 0:
        cands[pub_pid] = ('published', pub_start)
    else:
        for name in os.listdir('/proc'):
            if not name.isdigit():
                continue
            pid = int(name)
            try:
                state, ppid, start = stat(pid)
                cl = cmdline(pid)
            except (OSError, ValueError, IndexError):
                continue
            if ppid != parent or state in ('Z', 'X') or pid == os.getpid():
                continue
            parts = cl.split(b'\0')
            # session argv = [python, '-B', script, nonce] (+ trailing NUL): the nonce must be the LAST argument
            # (this reaper also carries the nonce, but not last, and is excluded by pid anyway)
            if len(parts) >= 3 and parts[-1] == b'' and parts[-2] == nonce:
                cands[pid] = ('nonce', start)
            elif cl == b'':
                cands[pid] = ('exiting', start)
    out = {'confirmed': True, 'killed': 0, 'waited': 0, 'gone': 0, 'notOurs': 0}
    for pid, (kind, start) in sorted(cands.items()):
        try:
            fd = os.pidfd_open(pid)
        except ProcessLookupError:
            out['gone'] += 1
            continue
        except OSError as e:
            if e.errno in (errno.ENOSYS, errno.EINVAL):
                return 3
            raise
        try:
            try:
                state, ppid, now = stat(pid)
            except (FileNotFoundError, ProcessLookupError):
                out['gone'] += 1  # reaped after open: the pidfd target (and the original) is dead
                continue
            except (OSError, ValueError, IndexError):
                return 4  # cannot verify: never signal, caller FAILS CLOSED
            if ppid != parent or now != start:
                out['notOurs'] += 1  # the PID was reused: the original process is already gone
                continue
            if kind != 'exiting':
                try:
                    signal.pidfd_send_signal(fd, signal.SIGKILL)
                    out['killed'] += 1
                except ProcessLookupError:
                    pass
            p = select.poll()
            p.register(fd, select.POLLIN)
            while not p.poll():
                pass
            out['waited'] += 1
        finally:
            os.close(fd)
    sys.stdout.write(json.dumps(out, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
