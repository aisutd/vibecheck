import subprocess
import json
import shutil
import tempfile
from pathlib import Path
import os
import sys

# Folders that are not the user's own code.
SKIP_DIRS = {"node_modules", ".venv", "venv", ".git", "dist", "build", "__pycache__", "vibecheck-reports"}

# Scan reports written into the project; scanning them is wasted work.
SKIP_FILES = {"findings.json", "trufflehog_report.json"}

# Which rules folder each file extension needs.
RULES_FOR_EXTENSION = {
    ".py": "python",
    ".js": "javascript",
    ".jsx": "javascript",
    ".ts": "typescript",
    ".tsx": "typescript",
}

# Generic rule subfolders to skip because TruffleHog already covers it.
GENERIC_SKIP = {"secrets"}

# Opengrep language names (and aliases) for each supported file type, when scanning chosen files.
LANGUAGES_FOR_EXTENSION = {
    ".py": {"python"},
    ".js": {"javascript", "js"},
    ".jsx": {"javascript", "js"},
    ".ts": {"typescript", "ts"},
    ".tsx": {"typescript", "ts"},
}

# Rules a full scan applies to every file, whatever its language.
ANY_FILE_LANGUAGES = {"generic", "regex"}

class OpengrepError(Exception):
    """Opengrep can't run or its output can't be read."""

def pick_rule_paths(target: Path, rules_root: Path) -> list[Path]:
    """Rule folders for the languages found in the project, plus generic rules except secrets."""
    needed = set()
    for _folder, dirs, files in os.walk(target):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            language = RULES_FOR_EXTENSION.get(Path(name).suffix.lower())
            if language:
                needed.add(language)

    paths = [rules_root / language for language in sorted(needed)]
    generic = rules_root / "generic"
    if paths and generic.is_dir():
        paths += sorted(sub for sub in generic.iterdir() if sub.is_dir() and sub.name not in GENERIC_SKIP)
    return paths

def is_env_file(path: Path) -> bool:
    return path.name == ".env" or path.name.startswith(".env.")


def languages_for(path: Path) -> set[str]:
    """Opengrep languages whose rules apply to this file; empty if the file type isn't supported."""
    if is_env_file(path):
        return set(ANY_FILE_LANGUAGES)
    languages = LANGUAGES_FOR_EXTENSION.get(path.suffix.lower())
    return languages | ANY_FILE_LANGUAGES if languages else set()


def resolve_files(target: Path, files: list[str]) -> list[Path]:
    """Chosen files as paths inside target; rejects anything outside it, skipped or unsupported."""
    root = target.resolve()
    resolved = []
    for name in files:
        path = (root / name).resolve()
        try:
            relative = path.relative_to(root)
        except ValueError:
            raise OpengrepError(f"File is outside the project: {name}")
        if any(part in SKIP_DIRS | {".vibecheck"} for part in relative.parts):
            raise OpengrepError(f"File is in a folder VibeCheck skips: {name}")
        if not path.is_file():
            raise OpengrepError(f"File does not exist: {name}")
        if not languages_for(path):
            raise OpengrepError(f"File type is not supported: {name}")
        resolved.append(path)
    return resolved


def pick_rules(rules_file: Path, languages: set[str], out_file: Path) -> int:
    """Write the rules from rules_file whose languages overlap `languages` to out_file; returns how many."""
    lines = rules_file.read_text(encoding="utf-8").split("\n")
    starts = [i for i, line in enumerate(lines) if line.startswith("- id:")]
    kept = []
    for index, start in enumerate(starts):
        end = starts[index + 1] if index + 1 < len(starts) else len(lines)
        rule = lines[start:end]
        rule_languages = set()
        for position, line in enumerate(rule):
            if line.startswith("  languages:"):
                inline = line.split(":", 1)[1].strip()
                if inline.startswith("["):
                    rule_languages = {item.strip().strip("'\"") for item in inline.strip("[]").split(",") if item.strip()}
                else:
                    for item in rule[position + 1:]:
                        if not item.startswith("  - "):
                            break
                        rule_languages.add(item[4:].strip().strip("'\""))
                break
        if rule_languages & languages:
            kept.append("\n".join(rule))
    out_file.write_text("rules:\n" + "\n".join(kept) + "\n", encoding="utf-8")
    return len(kept)


def run_opengrep(target: Path, rule_paths: list[Path], timeout: int = 300, files: list[Path] | None = None) -> dict:
    if shutil.which("opengrep") is None:
        raise OpengrepError("Opengrep is not installed or not on PATH.")
    if not target.exists():
        raise OpengrepError(f"Folder to scan does not exist: {target}")
    for rule in rule_paths:
        if not rule.exists():
            raise OpengrepError(f"Rules path does not exist: {rule}")

    # Build the command to run opengrep
    command = ["opengrep", "scan", "--json"]
    for rule in rule_paths:
        command += ["-f", str(rule)]
    if files:
        command += [str(path) for path in files]
    else:
        for skip in sorted(SKIP_DIRS | SKIP_FILES):
            command += ["--exclude", skip]
        command.append(str(target))

    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise OpengrepError(f"Scan took longer than {timeout} seconds.")

    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        raise OpengrepError(
            f"Opengrep failed (exit code {result.returncode}):\n{result.stderr}"
        )

if __name__ == "__main__":
    import argparse

    from report import normalize, write_findings_json

    parser = argparse.ArgumentParser(description="Run Opengrep and write reports.")
    parser.add_argument("target", type=Path, help="Folder to scan")
    parser.add_argument("--out", type=Path, default=Path("output"), help="Where to write reports")
    parser.add_argument("--files", nargs="+", metavar="FILE", help="Scan only these files (paths relative to target)")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[2]
    rules = [repo_root / "rules" / "rules.yaml"]

    try:
        if args.files:
            chosen = resolve_files(args.target, args.files)
            languages = set().union(*(languages_for(path) for path in chosen))
            with tempfile.TemporaryDirectory() as folder:
                picked = Path(folder) / "rules.yaml"
                count = pick_rules(rules[0], languages, picked)
                if count == 0:
                    raise OpengrepError("No rules apply to the chosen files.")
                print(f"Scanning {len(chosen)} file(s) with {count} rules", file=sys.stderr)
                raw = run_opengrep(args.target, [picked], files=chosen)
        else:
            raw = run_opengrep(args.target, rules)
    except OpengrepError as error:
        sys.exit(f"Opengrep scan failed: {error}")

    findings = normalize(raw, args.target)
    path = write_findings_json(findings, args.out)
    print(f"Wrote {len(findings)} findings to {path}")
   
