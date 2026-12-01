// A tool's own failure (isError true) and a caller mistake caught before anything ran (a normal result starting "NOT RUN:").
export class ToolError extends Error { override name = "ToolError"; }
export class NotRun extends ToolError { override name = "NotRun"; }
