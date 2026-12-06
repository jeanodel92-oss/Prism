#!/usr/bin/env python3
"""What the window costs while it waits (fork.12.7): CPU and GPU of the window at each "measure LABEL" line.

  power.py [SCENARIO.json [SECONDS]]   default tests/power-idle.json, 5 s; demo profile, through drive.sh

At each "measure LABEL" line of the scenario, during the pause that follows it: the CPU of the window's processes (the
GUI process and its WebKit processes, not the engines) per process and per thread, and their GPU use, read from the
DRM driver's per-client counters in /proc/PID/fdinfo (drm-cycles-*, as the xe driver reports them; engines with no
use are left out). Hyprland's own GPU use is printed too, but it includes everything else on the user's screen.
Before the window starts, a baseline of Hyprland without it. Run it on an otherwise idle machine; numbers are
measurements of this machine, not targets.

WEBKIT_SHOW_DAMAGE=1 in the environment makes WebKit paint what it redraws, which the scenario's shots then show.
"""

import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

from measure import GUI, TICK, children, cpu_ticks, is_engine


def gpu(pids):
    """Busy and total cycles per (DRM client, engine class) of `pids`."""
    busy, total = {}, {}
    for pid in pids:
        for path in glob.glob(f"/proc/{pid}/fdinfo/*"):
            try:
                with open(path) as f:
                    text = f.read()
            except OSError:
                continue
            client = re.search(r"drm-client-id:\s*(\d+)", text)
            if not client:
                continue
            for engine, cycles in re.findall(r"drm-cycles-(\w+):\s*(\d+)", text):
                busy[(client.group(1), engine)] = int(cycles)
            for engine, cycles in re.findall(r"drm-total-cycles-(\w+):\s*(\d+)", text):
                total[(client.group(1), engine)] = int(cycles)
    return busy, total


def gpu_share(before, after):
    """Percent of each engine class kept busy between the two readings."""
    share = {}
    for key, cycles in after[0].items():
        if key in before[0] and key in before[1] and key in after[1]:
            elapsed = after[1][key] - before[1][key]
            if elapsed > 0:
                share[key[1]] = share.get(key[1], 0) + (cycles - before[0][key]) / elapsed
    return {engine: round(value * 100, 1) for engine, value in share.items() if value > 0.0005}


def threads(pids):
    out = {}
    for pid in pids:
        for task in glob.glob(f"/proc/{pid}/task/*"):
            try:
                with open(f"{task}/stat") as f:
                    fields = f.read().rsplit(")", 1)[1].split()
                with open(f"{task}/comm") as f:
                    thread = f.read().strip()
                with open(f"/proc/{pid}/comm") as f:
                    process = f.read().strip()
            except OSError:
                continue
            out[(task, f"{process}/{thread}")] = int(fields[11]) + int(fields[12])
    return out


def hyprland():
    try:
        return [int(p) for p in subprocess.check_output(["pgrep", "-x", "Hyprland"], text=True).split()]
    except subprocess.CalledProcessError:
        return []


def measure(window, seconds):
    tree = [p for p in children(window) if not is_engine(p)]
    compositor = hyprland()
    gpu_before, compositor_before = gpu(tree), gpu(compositor)
    threads_before = threads(tree)
    time.sleep(seconds)
    gpu_after, compositor_after = gpu(tree), gpu(compositor)
    threads_after = threads(tree)
    per_process, per_thread = {}, {}
    for key, ticks in threads_after.items():
        if key not in threads_before:
            continue
        percent = (ticks - threads_before[key]) / TICK / seconds * 100
        process = key[1].split("/")[0]
        per_process[process] = per_process.get(process, 0) + percent
        per_thread[key[1]] = per_thread.get(key[1], 0) + percent
    return {
        "window_cpu_%": round(sum(per_process.values()), 1),
        "window_gpu_%": gpu_share(gpu_before, gpu_after),
        "hyprland_gpu_%": gpu_share(compositor_before, compositor_after),
        "per_process": {k: round(v, 1) for k, v in per_process.items() if round(v, 1)},
        "per_thread": {k: round(v, 1) for k, v in sorted(per_thread.items(), key=lambda kv: -kv[1]) if round(v, 1)},
    }


def main():
    scenario = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else f"{GUI}/tests/power-idle.json")
    seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 5
    compositor = hyprland()
    before = gpu(compositor)
    time.sleep(seconds)
    print(json.dumps({"open": "baseline-no-window", "hyprland_gpu_%": gpu_share(before, gpu(compositor))}), flush=True)
    scratch = tempfile.mkdtemp(prefix="prism-gui-power.")
    env = dict(os.environ, PRISM_GUI_PROFILE_DIR=scratch)
    proc = subprocess.Popen([f"{GUI}/scripts/drive.sh", scenario, f"{scratch}/shots", "1280x800@1", "--", "demo"],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
    window = None
    ok = False
    for line in proc.stdout:
        if "FAIL" in line or "drive: animations" in line:
            print(line.strip()[:1500], flush=True)
        if "power-ok" in line:
            ok = True
        m = re.search(r"drive: measure (\S+)", line)
        if not m:
            continue
        if window is None:
            window = int(subprocess.check_output(["pgrep", "-n", "-f", "target-drive/release/prism-gui"], text=True))
        print(json.dumps({"open": m.group(1), **measure(window, seconds)}), flush=True)
    proc.wait()
    print(json.dumps({"scenario_ok": ok, "shots": f"{scratch}/shots" if os.environ.get("POWER_KEEP_SHOTS") else None}))
    if not os.environ.get("POWER_KEEP_SHOTS"):
        shutil.rmtree(scratch, ignore_errors=True)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
