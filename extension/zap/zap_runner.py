import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
import os

from zap_convert import zap_to_findings
from explain import add_fixes

NETWORK = "vc-net-run"
APP = "vc-target"
IMAGE = "vc-target-image"
USE_PREBUILT_ZAP = os.getenv("VIBECHECK_USE_PREBUILT_ZAP") == "1"
ZAP_IMAGE = (
    "vibecheck-zap:dev" if USE_PREBUILT_ZAP else "ghcr.io/zaproxy/zaproxy:stable"
)
TOTAL_TIMEOUT = 600  # seconds for the whole scan

_deadline = None


class ZapError(Exception):
    """The dynamic scan could not run."""


def docker(*args, timeout=300):
    """Run a docker command, never past the overall deadline."""
    left = (_deadline - time.time()) if _deadline else timeout
    if left <= 0:
        raise ZapError("Overall time limit reached.")
    try:
        return subprocess.run(["docker", *args], capture_output=True,
                              text=True, timeout=min(timeout, left))
    except subprocess.TimeoutExpired:
        raise ZapError("A Docker step took too long.")


def cleanup():
    """Remove everything we created. Never raises."""
    for args in (("rm", "-f", APP), ("network", "rm", NETWORK), ("rmi", "-f", IMAGE)):
        try:
            subprocess.run(["docker", *args], capture_output=True, timeout=60)
        except Exception:
            pass


def find_port(project: Path):
    dockerfile = project / "Dockerfile"
    if not dockerfile.exists():
        raise ZapError("No Dockerfile in this project, so dynamic scan is unavailable.")
    match = re.search(r"^\s*EXPOSE\s+(\d+)", dockerfile.read_text(errors="ignore"), re.M)
    return int(match.group(1)) if match else None


# Runs inside the private network, using python that ships in the ZAP image.
CHECK_CODE = (
    "import urllib.request, urllib.error, sys\n"
    "try:\n"
    "    urllib.request.urlopen(sys.argv[1], timeout=3)\n"
    "except urllib.error.HTTPError:\n"
    "    pass\n"
    "except Exception:\n"
    "    sys.exit(1)\n"
)


def wait_until_up(port, seconds=120):
    end = time.time() + seconds
    while time.time() < end:
        state = docker("inspect", "-f", "{{.State.Running}}", APP)
        if state.stdout.strip() != "true":
            logs = docker("logs", "--tail", "15", APP)
            raise ZapError("The app stopped right after starting:\n" + (logs.stdout + logs.stderr)[-300:])
        r = docker("run", "--rm", "--network", NETWORK, "--memory", "256m",
                   ZAP_IMAGE, "python3", "-c", CHECK_CODE, f"http://{APP}:{port}")
        if r.returncode == 0:
            return
        time.sleep(0.25)
    raise ZapError(f"App did not start within {seconds} seconds.")


def run_zap(project: Path, port=None):
    global _deadline
    _deadline = time.time() + TOTAL_TIMEOUT
    if docker("info").returncode != 0:
        raise ZapError("Docker is not running. Open Docker Desktop.")
    port = port or find_port(project)
    if not port:
        raise ZapError("Could not find the app's port. Pass it with --port.")
    workdir = Path(tempfile.mkdtemp(prefix="vc-zap-"))  # fresh and empty every run
    workdir.chmod(0o777)
    try:
        cleanup()  # clear leftovers from an earlier run
        docker("network", "create", NETWORK)
        b = docker("build", "-t", IMAGE, str(project), timeout=TOTAL_TIMEOUT)
        if b.returncode != 0:
            raise ZapError("Could not build the app:\n" + b.stderr[-400:])
        r = docker("run", "-d", "--name", APP, "--network", NETWORK,
                   "--memory", "1g", "--cpus", "1", "--pids-limit", "256",
                   "--cap-drop", "ALL", "--security-opt", "no-new-privileges", IMAGE)
        if r.returncode != 0:
            raise ZapError("Could not start the app:\n" + r.stderr[-300:])
        wait_until_up(port)
        r = docker("run", "--rm", "--network", NETWORK,
                   "--memory", "2g", "--cpus", "2",
                   "-v", f"{workdir}:/zap/wrk/:rw", ZAP_IMAGE,
                   "zap-baseline.py", "-t", f"http://{APP}:{port}",
                   "-J", "zap.json", "-I",
                   *(["-z", "-silent"] if USE_PREBUILT_ZAP else []),
                   timeout=TOTAL_TIMEOUT)
        if r.returncode not in (0, 1, 2):
            raise ZapError(
                f"ZAP failed (exit code {r.returncode}).\n"
                f"stderr:\n{r.stderr[-2000:]}\n"
                f"stdout:\n{r.stdout[-1000:]}"
            )
        report = workdir / "zap.json"
        if not report.exists():
            raise ZapError(
                f"ZAP made no report (exit code {r.returncode}).\n"
                f"stderr:\n{r.stderr[-2000:]}\n"
                f"stdout:\n{r.stdout[-1000:]}"
            )
        raw = json.loads(report.read_text(encoding="utf-8"))
        return add_fixes(zap_to_findings(raw))
    finally:
        cleanup()
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Usage: python zap_runner.py <project folder> [--port N]")
    project = Path(sys.argv[1])
    port = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else None
    start = time.time()
    try:
        if not project.is_dir():
            raise ZapError(f"Project folder not found: {project}")
        out = project / "zap_findings.json"
        if out.is_symlink():
            raise ZapError("zap_findings.json is a symlink, refusing to write through it.")
        findings = run_zap(project, port)
    except ZapError as e:
        sys.exit(f"Dynamic scan unavailable: {e}")
    out.write_text(
        json.dumps({"count": len(findings), "findings": findings}, indent=2),
        encoding="utf-8",
    )
    print(f"Wrote {len(findings)} findings in {int(time.time() - start)} seconds")
