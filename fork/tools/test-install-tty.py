"""Check both confirmations with a terminal and a script piped to sh."""
import os
from pathlib import Path
import pty
import signal
import subprocess

source = (Path(__file__).resolve().parents[1] / "scripts/install.sh").read_text()
start = source.index("offer_command() {")
probe = source[start:source.index("\n}", start) + 2] + """
sudo() {
    [ -t 0 ] && read -r answer && [ "$answer" = y ] || exit 1
    echo "installed $*"
}
offer_command 'sudo dnf install webkitgtk4.1'
offer_command 'sudo dnf install labwc'
offer_command 'sudo dnf install optional'
echo finished
"""
pid, terminal = pty.fork()
if not pid:
    signal.alarm(10)
    result = subprocess.run(["sh"], input=probe, text=True, stdout=subprocess.PIPE, timeout=5)
    assert result.returncode == 0
    assert result.stdout.splitlines() == ["installed dnf install webkitgtk4.1", "installed dnf install labwc", "finished"]
    os._exit(0)
os.write(terminal, b"y\ny\ny\ny\nn\n")
assert os.waitpid(pid, 0)[1] == 0
os.close(terminal)
assert subprocess.run(["sh"], input=probe, capture_output=True, text=True, check=True).stdout == "finished\n"
