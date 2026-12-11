"""Start and stop the DNSC Hub, mock Registrar and scheduler for a local demo."""
import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from getpass import getpass
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PYTHON = sys.executable
LOG_DIR = ROOT / "runtime" / "launcher"

def free_port(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind(("127.0.0.1", port))
        except OSError as error:
            raise RuntimeError(f"Port {port} is in use. Close the other app or choose a different port.") from error

def wait_for(url, process, log_path):
    end = time.monotonic() + 15
    while time.monotonic() < end:
        if process.poll() is not None:
            raise RuntimeError(f"A service stopped during startup. See {log_path}.")
        try:
            with urllib.request.urlopen(url, timeout=1) as response:
                if response.status == 200:
                    return
        except (urllib.error.URLError, TimeoutError):
            time.sleep(0.25)
    raise RuntimeError(f"A service did not respond at {url}. See {log_path}.")

def prepare_environment(port, mock_port):
    from backend.integrations import sign_manifest
    from manage import configure_demo, load_env

    env_file = ROOT / ".env"
    if not env_file.exists():
        configure_demo(f"http://localhost:{port}", local_http=True)
    load_env()
    if os.environ.get("HUB_DEMO") != "1":
        raise RuntimeError("The local launcher requires a demo .env. Use a fresh copy of the project folder.")
    key = os.environ.get("HUB_STARTER_IMPORT_KEY")
    entered = key is None
    if entered:
        print("Paste the demo verification key from the original IT312 starter-kit README.", flush=True)
        key = getpass("Starter HMAC key (input is hidden): ").strip()
    manifest_path = next((ROOT / "fixtures" / "drop_folder").glob("*.manifest.json"))
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    signature = manifest.pop("signature")
    if sign_manifest(manifest, key) != signature:
        raise RuntimeError("The starter HMAC key does not match the supplied exports. Check the original starter-kit README.")
    if entered:
        with env_file.open("a", encoding="utf-8") as handle:
            handle.write(f"HUB_STARTER_IMPORT_KEY={key}\n")
    return {
        **os.environ,
        "HUB_COOKIE_SECURE": "0",
        "HUB_PREVIEW_COOKIE": "0",
        "HUB_PUBLIC_URL": f"http://localhost:{port}",
        "REGISTRAR_URL": f"http://127.0.0.1:{mock_port}/api/v1/students",
        "PYTHONUNBUFFERED": "1",
    }

def start(*args, environment, port=None):
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    path = LOG_DIR / f"{args[0]}.log"
    command = [PYTHON, "manage.py", *args]
    if args[0] == "mock" and os.name == "nt":
        # Launch the mock directly so the Windows launcher owns and can stop its process.
        environment = {**environment, "PORT": str(port), "REGISTRAR_API_KEY": environment["REGISTRAR_KEY"]}
        command = [PYTHON, "fixtures/registrar/registrar_mock_api.py"]
    with path.open("a", encoding="utf-8") as log:
        process = subprocess.Popen(command, env=environment, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
    return process, path

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=3000)
    parser.add_argument("--mock-port", type=int, default=3101)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    if args.port == args.mock_port or any(not 1024 <= port <= 65535 for port in (args.port, args.mock_port)):
        parser.error("Choose two different ports between 1024 and 65535.")
    os.chdir(ROOT)
    processes = []
    try:
        free_port(args.port)
        free_port(args.mock_port)
        environment = prepare_environment(args.port, args.mock_port)
        mock, log = start("mock", "--port", str(args.mock_port), environment=environment, port=args.mock_port)
        processes.append(mock)
        wait_for(f"http://127.0.0.1:{args.mock_port}/api/v1/health", mock, log)
        subprocess.run([PYTHON, "manage.py", "seed-demo"], env=environment, check=True)
        from backend.demo import write_local_demo_logins
        try:
            logins = write_local_demo_logins(ROOT / "DNSC-Demo-Logins.txt", environment["HUB_PUBLIC_URL"])
        except (OSError, RuntimeError) as error:
            print(f"Could not write the Notepad login sheet: {error}", file=sys.stderr)
        else:
            print(f"Notepad login sheet: {logins}", flush=True)
        hub, log = start("serve", "--host", "127.0.0.1", "--port", str(args.port), environment=environment)
        processes.append(hub)
        wait_for(f"http://127.0.0.1:{args.port}/api/config", hub, log)
        scheduler, _ = start("schedule", environment=environment)
        processes.append(scheduler)
        url = environment["HUB_PUBLIC_URL"]
        print(f"DNSC e-Clearance Hub is running at {url}", flush=True)
        print("Choose Student, Office staff, or Registrar under Explore with sample data.")
        print("Keep this window open. Press Ctrl+C here to stop the services.", flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        while hub.poll() is None and mock.poll() is None and scheduler.poll() is None:
            time.sleep(0.5)
        raise RuntimeError(f"A service stopped. See the logs in {LOG_DIR}.")
    except KeyboardInterrupt:
        print("\nStopping the local Hub.")
    except (ImportError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"Could not start the Hub: {error}", file=sys.stderr)
        return 1
    finally:
        for process in reversed(processes):
            if process.poll() is None:
                process.terminate()
        for process in processes:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
