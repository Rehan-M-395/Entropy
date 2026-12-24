"""Canonical OpenAI-compatible tool declarations and argument validation."""
import json


TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "list_files",
            "description": (
                "List workspace files and directories when their paths or structure are unknown. "
                "Batch independent directory listings with other independent searches in one response; "
                "wait when the directory path depends on an earlier result."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "default": "."},
                    "recursive": {"type": "boolean", "default": False},
                    "max_depth": {"type": ["integer", "null"], "minimum": 0, "maximum": 32},
                    "include_hidden": {"type": "boolean", "default": False},
                },
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": (
                "Read a specific workspace file, optionally by line range. Use paths returned by searches. "
                "Read only relevant files; read multiple known independent files together in one response. "
                "Wait to read a path when it depends on an earlier search result, and do not reread available contents."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "minLength": 1},
                    "start_line": {"type": ["integer", "null"], "minimum": 1},
                    "end_line": {"type": ["integer", "null"], "minimum": 1},
                },
                "required": ["path"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_files",
            "description": (
                "Find workspace files by filename or partial filename, not by source contents. "
                "Use when a needed file path is unknown. Combine independently useful searches for filenames "
                "in one response; wait when a later search path depends on an earlier result, and avoid near-duplicate searches."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "minLength": 1},
                    "path": {"type": "string", "default": "."},
                    "extension": {"type": ["string", "null"]},
                    "max_results": {"type": "integer", "minimum": 1, "maximum": 200, "default": 50},
                },
                "required": ["query"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "search_code",
            "description": (
                "Search source-code contents for a keyword, function, class, or pattern. "
                "Use a directory path, never a file path; use read_file for a specific file. "
                "Batch independent searches in one response, avoid near-duplicate searches, and wait when a search depends on earlier results."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "minLength": 1},
                    "path": {"type": "string", "default": "."},
                    "file_pattern": {"type": ["string", "null"]},
                    "case_sensitive": {"type": "boolean", "default": False},
                    "max_results": {"type": "integer", "minimum": 1, "maximum": 100, "default": 50},
                },
                "required": ["query"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_file_info",
            "description": (
                "Get metadata for a known workspace file or directory; use read_file for contents. "
                "Independent known paths can be checked together in one response; wait when a path depends on prior results."
            ),
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string", "minLength": 1}},
                "required": ["path"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "create_file",
            "description": (
                "Create a new workspace file with the supplied complete content, creating parent directories as needed. "
                "It fails if the target already exists. Use only when the user explicitly asks to create or write a file. "
                "This returns a pending review proposal; the file is not on disk until approval. "
                "Independent writes to distinct paths can run together; wait when a path or content depends on an earlier result."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "minLength": 1},
                    "content": {"type": "string"},
                },
                "required": ["path", "content"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edit_file",
            "description": (
                "Propose replacing the complete content of an existing workspace file. It fails if the target is missing. "
                "The file is not changed until approval. "
                "Use only when the user explicitly asks to change a file; review or explanation requests do not authorize edits. "
                "Independent edits to distinct paths can run together; sequence calls when one depends on another."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "minLength": 1},
                    "content": {"type": "string"},
                },
                "required": ["path", "content"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_command",
            "description": (
                "Propose running a developer command in the active workspace. The command runs only after approval "
                "(except explicitly configured auto-approved safe checks); a pending proposal has not run. "
                "Use a workspace-relative working_directory. Commands that depend on earlier results must be sequential; "
                "independent commands may be proposed together, but do not batch commands that modify the same state. "
                "Returns a process_id after start; poll long-running work with get_terminal_output."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "minLength": 1},
                    "working_directory": {"type": "string", "default": "."},
                    "timeout": {"type": "integer", "minimum": 1000, "maximum": 900000, "default": 120000},
                },
                "required": ["command"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_terminal_output",
            "description": "Retrieve only new stdout and stderr for an Entropy-managed process. Use the process_id returned by an approved run_command; poll sequentially when the process is still running. Independent process IDs may be polled together.",
            "parameters": {"type": "object", "properties": {"process_id": {"type": "string", "minLength": 1}}, "required": ["process_id"], "additionalProperties": False},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "stop_command",
            "description": "Stop a running Entropy-managed process by its process_id. This affects only a process started by an approved run_command in the active workspace. Independent processes may be stopped together; wait when a process ID depends on an earlier result.",
            "parameters": {"type": "object", "properties": {"process_id": {"type": "string", "minLength": 1}}, "required": ["process_id"], "additionalProperties": False},
        },
    },
]

BY_NAME = {tool["function"]["name"]: tool["function"] for tool in TOOLS}


def validate_tool_call(name: str, raw_arguments: str) -> dict:
    """Validate a model call against the same argument contract used by Electron."""
    if name not in BY_NAME:
        raise ValueError("Unknown tool")
    try:
        args = json.loads(raw_arguments)
    except (TypeError, json.JSONDecodeError) as error:
        raise ValueError("Tool arguments must be valid JSON") from error
    if not isinstance(args, dict):
        raise ValueError("Tool arguments must be a JSON object")

    schema = BY_NAME[name]["parameters"]
    properties = schema["properties"]
    unknown = set(args) - set(properties)
    if unknown:
        raise ValueError(f"Unexpected argument: {sorted(unknown)[0]}")
    for required in schema.get("required", []):
        if required not in args:
            raise ValueError(f"Missing required argument: {required}")

    for key, value in args.items():
        prop = properties[key]
        declared_types = prop["type"] if isinstance(prop["type"], list) else [prop["type"]]
        actual = (
            "boolean" if isinstance(value, bool)
            else "integer" if isinstance(value, int)
            else "string" if isinstance(value, str)
            else "null" if value is None
            else "object"
        )
        if actual not in declared_types:
            raise ValueError(f"Invalid type for {key}")
        if actual == "integer":
            if value < prop.get("minimum", value) or value > prop.get("maximum", value):
                raise ValueError(f"Out of range: {key}")
        if actual == "string" and len(value) < prop.get("minLength", 0):
            raise ValueError(f"Invalid value for {key}")

    if name == "read_file" and args.get("start_line") is not None and args.get("end_line") is not None:
        if args["end_line"] < args["start_line"]:
            raise ValueError("end_line must be greater than or equal to start_line")
    if name == "run_command":
        if not args.get("command", "").strip() or len(args["command"]) > 20000:
            raise ValueError("Command must contain 1–20000 characters")
        if args.get("working_directory") and (args["working_directory"].startswith(("/", "\\")) or ".." in args["working_directory"].replace("\\", "/").split("/")):
            raise ValueError("Working directory must be relative to the workspace")

    return {**{key: prop["default"] for key, prop in properties.items() if "default" in prop}, **args}
