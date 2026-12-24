import asyncio
import json
import os
import tempfile
import unittest
from uuid import UUID
from unittest.mock import patch

from backend import conversations, main
from backend.tool_registry import TOOLS


async def inline_thread(function, *args, **kwargs):
    return function(*args, **kwargs)


class ToolPlanningTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"ENTROPY_DATA_DIR": self.temp.name})
        self.env.start()
        self.thread = patch.object(main.asyncio, "to_thread", inline_thread)
        self.thread.start()
        conversations.initialize()
        self.conversation_id = conversations.create_conversation()["id"]
        conversations.append_user_message(
            self.conversation_id,
            "Find the config loading code and any tests that cover it.",
        )

    def tearDown(self):
        self.thread.stop()
        self.env.stop()
        self.temp.cleanup()

    async def test_one_model_response_can_request_independent_tools_together(self):
        # Reproducible Qwen-shaped response: two independent searches plus
        # a known-path read. The API must preserve every call for Promise.all.
        model_response = {
            "content": None,
            "tool_calls": [
                {"id": "search-config", "type": "function", "function": {
                    "name": "search_code",
                    "arguments": json.dumps({"query": "load_config", "file_pattern": "*.py"}),
                }},
                {"id": "search-tests", "type": "function", "function": {
                    "name": "search_files",
                    "arguments": json.dumps({"query": "test"}),
                }},
                {"id": "read-known", "type": "function", "function": {
                    "name": "read_file",
                    "arguments": json.dumps({"path": "backend/config.py", "start_line": 1, "end_line": 40}),
                }},
            ],
        }
        response = await main._finish_model_turn(self.conversation_id, model_response, 0)
        self.assertEqual(response["status"], "tool_calls")
        self.assertEqual(response["iteration"], 1)
        self.assertEqual([call["id"] for call in response["tool_calls"]],
                         ["search-config", "search-tests", "read-known"])
        self.assertEqual([call["function"]["name"] for call in response["tool_calls"]],
                         ["search_code", "search_files", "read_file"])
        history = conversations.model_history(self.conversation_id)
        self.assertEqual(history[-1]["tool_calls"], response["tool_calls"])

    def test_tool_results_keep_standard_ids_and_json_content_for_next_turn(self):
        calls = [{"id": f"call-{i}", "type": "function", "function": {
            "name": "search_code", "arguments": json.dumps({"query": f"term-{i}"})
        }} for i in range(2)]
        conversations.append_tool_call_message(self.conversation_id, calls)
        result_content = json.dumps({"matches": [{"path": "src/a.py", "line": 8, "text": "load config"}]})
        conversations.append_tool_result(self.conversation_id, "call-0", result_content)
        conversations.append_tool_result(self.conversation_id, "call-1", json.dumps({"matches": []}))
        history = conversations.model_history(self.conversation_id)
        self.assertEqual(history[-2], {"role": "tool", "tool_call_id": "call-0", "content": result_content})
        self.assertEqual(history[-1]["tool_call_id"], "call-1")
        self.assertEqual(json.loads(history[-2]["content"])["matches"][0]["line"], 8)

    async def test_create_and_edit_tools_keep_call_ids_across_rounds(self):
        create_call = {"id": "create-round-1", "type": "function", "function": {
            "name": "create_file", "arguments": json.dumps({"path": "src/new.ts", "content": "export {};"}),
        }}
        first = await main._finish_model_turn(self.conversation_id, {"tool_calls": [create_call]}, 0)
        self.assertEqual(first["tool_calls"][0]["id"], "create-round-1")

        edit_call = {"id": "edit-round-2", "type": "function", "function": {
            "name": "edit_file", "arguments": json.dumps({"path": "src/new.ts", "content": "export const ready = true;"}),
        }}
        with patch.object(main, "_send_chat", return_value={"tool_calls": [edit_call]}):
            second = await main.continue_chat(main.ContinueChatRequest(
                conversation_id=self.conversation_id,
                results=[main.ToolResult(tool_call_id="create-round-1", content=json.dumps({"created": True}))],
                iteration=1,
            ))

        self.assertEqual(second["status"], "tool_calls")
        self.assertEqual(second["iteration"], 2)
        self.assertEqual(second["tool_calls"][0]["id"], "edit-round-2")
        history = conversations.model_history(self.conversation_id)
        self.assertEqual(history[-2]["tool_call_id"], "create-round-1")
        self.assertEqual(history[-1]["tool_calls"][0]["id"], "edit-round-2")

    async def test_proposal_outcome_is_saved_for_the_next_model_turn(self):
        body = main.ProposalOutcomeRequest(
            conversation_id=self.conversation_id,
            proposal_id="proposal-1",
            path="src/new.ts",
            status="accepted",
        )
        response = await main.record_proposal_outcome(body)
        self.assertIn("accepted", response["assistant_message"]["content"])
        history = conversations.model_history(self.conversation_id)
        self.assertEqual(history[-1]["role"], "assistant")
        self.assertIn("src/new.ts", history[-1]["content"])

    async def test_command_outcome_is_saved_without_output_or_command_text(self):
        body = main.CommandOutcomeRequest(
            conversation_id=self.conversation_id,
            proposal_id="cmd-proposal-1",
            working_directory="backend",
            status="completed",
            exit_code=0,
            process_id="entropy-process-1",
        )
        response = await main.record_command_outcome(body)
        text = response["assistant_message"]["content"]
        self.assertIn("completed", text)
        self.assertIn("Exit code: 0", text)
        self.assertIn("entropy-process-1", text)
        self.assertNotIn("SECRET_VALUE", text)

    async def test_chat_and_retrieval_reject_a_conversation_from_another_project(self):
        project_one = UUID("11111111-1111-4111-8111-111111111111")
        project_two = UUID("22222222-2222-4222-8222-222222222222")
        scoped = conversations.create_conversation(str(project_one))
        with self.assertRaises(main.HTTPException) as retrieval_error:
            main.get_conversation(scoped["id"], project_two)
        self.assertEqual(retrieval_error.exception.status_code, 404)
        with self.assertRaises(main.HTTPException) as chat_error:
            await main.chat(main.ChatRequest(conversation_id=scoped["id"], message="wrong project", project_id=project_two))
        self.assertEqual(chat_error.exception.status_code, 404)
        self.assertEqual(conversations.conversation_messages(scoped["id"]), [])

        with patch.object(main, "_send_chat", return_value={"content": "scoped answer"}):
            answer = await main.chat(main.ChatRequest(conversation_id=scoped["id"], message="right project", project_id=project_one))
        self.assertEqual(answer["content"], "scoped answer")
        history = conversations.model_history(scoped["id"])
        self.assertEqual([item["content"] for item in history], ["right project", "scoped answer"])

    async def test_continue_rejects_cross_project_before_appending_tool_results(self):
        project_one = UUID("33333333-3333-4333-8333-333333333333")
        project_two = UUID("44444444-4444-4444-8444-444444444444")
        scoped = conversations.create_conversation(str(project_one))
        call = {"id": "project-call", "type": "function", "function": {"name": "list_files", "arguments": "{}"}}
        conversations.append_tool_call_message(scoped["id"], [call])
        body = main.ContinueChatRequest(
            conversation_id=scoped["id"],
            results=[main.ToolResult(tool_call_id="project-call", content="[]")],
            iteration=1,
            project_id=project_two,
        )
        with self.assertRaises(main.HTTPException) as error:
            await main.continue_chat(body)
        self.assertEqual(error.exception.status_code, 404)
        self.assertEqual([item["role"] for item in conversations.model_history(scoped["id"])], ["assistant"])

    def test_prompt_and_descriptions_explain_evidence_planning_and_batching(self):
        prompt = main.SYSTEM_PROMPT.lower()
        for instruction in ("identify the evidence", "independent", "one tool-call response",
                            "avoid repeating searches", "correct it before retrying", "path must be a directory", "after each batch", "stop using tools once"):
            self.assertIn(instruction, prompt)
        descriptions = {item["function"]["name"]: item["function"]["description"].lower()
                        for item in TOOLS}
        self.assertEqual(set(descriptions), {
            "list_files", "read_file", "search_files", "search_code", "get_file_info", "create_file", "edit_file", "run_command", "get_terminal_output", "stop_command"
        })
        self.assertIn("multiple known independent files together", descriptions["read_file"])
        self.assertIn("avoid near-duplicate searches", descriptions["search_code"])
        self.assertIn("independently useful searches", descriptions["search_files"])
        self.assertIn("independent known paths", descriptions["get_file_info"])
        self.assertIn("only when the user explicitly asks", descriptions["create_file"])
        self.assertIn("complete content", descriptions["edit_file"])


if __name__ == "__main__":
    unittest.main()
