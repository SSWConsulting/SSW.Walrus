"""The one door to the AI: `claude -p --output-format json`, no tools.

Everything the AI returns is treated as untrusted labels: anything that does not
parse is skipped, never raised. Tests pass a fake `runner`; no real call is made.
"""
import json
import re
import subprocess
import tempfile

CALL_TIMEOUT_S = 180
MAX_TIMEOUTS = 2      # after this many slow calls, stop: the job's time budget matters more


class AIUnavailable(Exception):
    """The `claude` CLI is missing, can't run, or failed: no more calls this run."""


class AITimeout(Exception):
    """One call took too long: skip it, keep going."""


def subprocess_runner(args, prompt, timeout=CALL_TIMEOUT_S):
    """Run the CLI with the prompt on stdin; return its stdout. It runs from the
    temp folder so no project CLAUDE.md (the survey-analysis instructions) is
    loaded into a labelling call."""
    try:
        proc = subprocess.run(args, input=prompt, capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=timeout, cwd=tempfile.gettempdir())
    except subprocess.TimeoutExpired as e:
        raise AITimeout(f"{args[0]} timed out after {timeout}s") from e
    except OSError as e:          # not found, not executable, …
        raise AIUnavailable(f"{args[0]} could not run: {e}") from e
    if proc.returncode != 0:
        raise AIUnavailable(f"{args[0]} exited {proc.returncode}: {(proc.stderr or '').strip()[:300]}")
    return proc.stdout


_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)```", re.S | re.I)


def extract_json(text):
    """The JSON value in a model reply (bare, fenced, or wrapped in prose), else None."""
    if not isinstance(text, str):
        return None
    candidates = [text.strip()] + [m.strip() for m in _FENCE_RE.findall(text)]
    for open_, close in (("[", "]"), ("{", "}")):
        i, j = text.find(open_), text.rfind(close)
        if 0 <= i < j:
            candidates.append(text[i:j + 1])
    for c in candidates:
        try:
            return json.loads(c)
        except (ValueError, TypeError):
            continue
    return None


class Claude:
    def __init__(self, runner=None, model=None, max_calls=None, command="claude", log=None):
        self.runner = runner or subprocess_runner
        self.model = model
        self.max_calls = max_calls
        self.command = command
        self.log = log or (lambda msg: None)
        self.calls = 0
        self.timeouts = 0
        self.available = True

    def args(self):
        a = [self.command, "-p", "--output-format", "json", "--tools", "", "--no-session-persistence"]
        return a + (["--model", self.model] if self.model else [])

    def can_call(self):
        return self.available and (self.max_calls is None or self.calls < self.max_calls)

    def ask(self, prompt):
        """The parsed JSON the model replied with, or None (skipped, never raised)."""
        if not self.can_call():
            return None
        self.calls += 1
        try:
            out = self.runner(self.args(), prompt)
        except AIUnavailable as e:
            self.available = False
            self.log(f"AI unavailable, no more calls this run: {e}")
            return None
        except AITimeout as e:
            self.timeouts += 1
            if self.timeouts >= MAX_TIMEOUTS:
                self.available = False
                self.log(f"AI too slow ({self.timeouts} timeouts), no more calls this run: {e}")
            else:
                self.log(f"AI call skipped: {e}")
            return None
        envelope = extract_json(out) if isinstance(out, str) else None
        if not isinstance(envelope, dict):
            self.log("AI reply was not a JSON envelope; skipped")
            return None
        if envelope.get("is_error"):
            self.log(f"AI returned an error; skipped: {str(envelope.get('result'))[:200]}")
            return None
        value = extract_json(envelope.get("result"))
        if value is None:
            self.log("AI result held no JSON; skipped")
        return value
