"""Terminal tool. Commands always run through the configured sandbox."""

from __future__ import annotations

from pydantic import Field

from ..permissions import Decision
from .base import NeedsDevice, Tool, ToolArgs, ToolError, ToolResult, require


class RunCommandArgs(ToolArgs):
    command: str = Field(description="Shell command to run in the workspace.")
    cwd: str = Field(".", description="Working directory, relative to the workspace.")
    timeout_seconds: int = Field(60, ge=1, le=1800, description="Kill the command after this many seconds.")


class RunCommand(Tool):
    name = "run_command"
    description = ("Run a shell command in the sandboxed terminal. Read-only commands run immediately; anything "
                   "else waits for the user's approval. No interactive input is possible.")
    Args = RunCommandArgs
    replay = "ask"                  # a half-finished command is not repeated without the user
    device_only = "the terminal on your PC"   # a cloud worker saves progress and waits for the PC

    def _decide(self, args, ctx) -> tuple[Decision, object]:
        cwd = ctx.engine.resolve(args.cwd)
        if ctx.sandbox.name == "unavailable":
            return Decision.deny(ctx.sandbox.description), cwd
        decision = ctx.engine.check_command(args.command, cwd, sandbox_isolated=ctx.sandbox.isolated,
                                            shell=ctx.sandbox.shell)
        return decision, cwd

    def check(self, args, ctx):
        return self._decide(args, ctx)[0]

    async def run(self, args, ctx):
        decision, cwd = self._decide(args, ctx)
        require(decision, ctx)
        if ctx.role == "cloud":
            raise NeedsDevice("the terminal on your PC")
        if not cwd.path.is_dir():
            raise ToolError(f"working directory not found: {args.cwd}")
        result = await ctx.sandbox.run(args.command, cwd.path, float(args.timeout_seconds), ctx.cancel)
        if result.error:
            return ToolResult(False, f"The sandbox could not run the command: {result.error}",
                              summary="sandbox error", data={"sandbox": result.backend})
        if result.cancelled:
            state, status = "cancelled by the user; the process tree was killed", "error"
        elif result.timed_out:
            state, status = f"timed out after {args.timeout_seconds}s; the process tree was killed", "timeout"
        else:
            state, status = f"exit code {result.exit_code}", "ok" if result.exit_code == 0 else "error"
        output = result.output.rstrip() or "(no output)"
        if result.truncated:
            output += "\n[output truncated]"
        content = f"{state} · sandbox: {result.backend} · {result.duration:.1f}s\n--- output ---\n{output}"
        return ToolResult(status == "ok", content, summary=state, status=status, untrusted=True,
                          origin="command output", data={"sandbox": result.backend, "exit_code": result.exit_code})
