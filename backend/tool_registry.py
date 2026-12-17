"""Canonical OpenAI-compatible tool declarations and argument validation."""
import json

TOOLS = [
    {"type": "function", "function": {"name": "list_files", "description": "List workspace files and directories.", "parameters": {"type": "object", "properties": {"path": {"type": "string", "default": "."}, "recursive": {"type": "boolean", "default": False}, "max_depth": {"type": ["integer", "null"], "minimum": 0}, "include_hidden": {"type": "boolean", "default": False}}, "additionalProperties": False}}},
    {"type": "function", "function": {"name": "read_file", "description": "Read a text file from the workspace, optionally by line range.", "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "start_line": {"type": ["integer", "null"], "minimum": 1}, "end_line": {"type": ["integer", "null"], "minimum": 1}}, "required": ["path"], "additionalProperties": False}}},
    {"type": "function", "function": {"name": "search_files", "description": "Find workspace files by name or glob pattern.", "parameters": {"type": "object", "properties": {"query": {"type": "string"}, "path": {"type": "string", "default": "."}, "extension": {"type": ["string", "null"]}, "max_results": {"type": "integer", "minimum": 1, "maximum": 200}}, "required": ["query"], "additionalProperties": False}}},
    {"type": "function", "function": {"name": "search_code", "description": "Search text in workspace source files.", "parameters": {"type": "object", "properties": {"query": {"type": "string"}, "path": {"type": "string", "default": "."}, "file_pattern": {"type": ["string", "null"]}, "case_sensitive": {"type": "boolean", "default": False}, "max_results": {"type": "integer", "minimum": 1, "maximum": 100}}, "required": ["query"], "additionalProperties": False}}},
    {"type": "function", "function": {"name": "get_file_info", "description": "Get safe metadata about a workspace file or directory.", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"], "additionalProperties": False}}},
]
BY_NAME = {tool["function"]["name"]: tool["function"] for tool in TOOLS}


def validate_tool_call(name: str, raw_arguments: str) -> dict:
    if name not in BY_NAME:
        raise ValueError("Unknown tool")
    args = json.loads(raw_arguments)
    if not isinstance(args, dict):
        raise ValueError("Tool arguments must be a JSON object")
    schema = BY_NAME[name]["parameters"]
    if schema.get("additionalProperties") is False and set(args) - set(schema["properties"]):
        raise ValueError("Unexpected tool argument")
    for required in schema.get("required", []):
        if required not in args:
            raise ValueError(f"Missing required argument: {required}")
    for key, value in args.items():
        prop = schema["properties"][key]
        allowed = prop["type"] if isinstance(prop["type"], list) else [prop["type"]]
        actual = "boolean" if isinstance(value, bool) else "integer" if isinstance(value, int) else "string" if isinstance(value, str) else "null" if value is None else "object"
        if actual not in allowed:
            raise ValueError(f"Invalid type for {key}")
        if actual == "integer" and (value < prop.get("minimum", value) or value > prop.get("maximum", value)):
            raise ValueError(f"Out of range: {key}")
    return {**{key: value.get("default") for key, value in schema["properties"].items() if "default" in value}, **args}
