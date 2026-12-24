import asyncio
import base64
import os
import tempfile
import unittest
from io import BytesIO
from unittest.mock import patch

from PIL import Image

from backend import conversations, main


async def inline_thread(function, *args, **kwargs):
    return function(*args, **kwargs)


def png_bytes(color=(220, 20, 60), size=(32, 24)):
    output = BytesIO()
    Image.new("RGB", size, color).save(output, format="PNG")
    return output.getvalue()


class ImageAttachmentTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.previous = os.environ.get("ENTROPY_DATA_DIR")
        os.environ["ENTROPY_DATA_DIR"] = self.temp_dir.name
        conversations.initialize()
        self.conversation = conversations.create_conversation("11111111-1111-4111-8111-111111111111")

    def tearDown(self):
        if self.previous is None:
            os.environ.pop("ENTROPY_DATA_DIR", None)
        else:
            os.environ["ENTROPY_DATA_DIR"] = self.previous
        self.temp_dir.cleanup()

    def input(self, raw=None, filename="design.png", media_type="image/png"):
        data = raw if raw is not None else png_bytes()
        return main.ImageAttachmentInput(filename=filename, media_type=media_type, data=base64.b64encode(data).decode("ascii"))

    def test_valid_image_is_saved_and_reconstructed_as_multimodal_history(self):
        body = main.ChatRequest(conversation_id=self.conversation["id"], project_id=self.conversation["project_id"], message="Describe this screenshot", attachments=[self.input()])
        with patch.object(main.asyncio, "to_thread", inline_thread), patch.object(main, "_send_chat", return_value={"content": "A red image."}) as send:
            result = asyncio.run(main.chat(body))
        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["user_attachments"][0]["filename"], "design.png")
        history = send.call_args.args[0]
        image_message = history[0]
        self.assertEqual(image_message["role"], "user")
        self.assertEqual(image_message["content"][0], {"type": "text", "text": "Describe this screenshot"})
        self.assertTrue(image_message["content"][-1]["image_url"]["url"].startswith("data:image/png;base64,"))
        loaded = conversations.get_conversation(self.conversation["id"], self.conversation["project_id"])
        self.assertEqual(len(loaded["messages"][0]["attachments"]), 1)
        self.assertEqual(loaded["messages"][0]["attachments"][0]["filename"], "design.png")

    def test_image_only_message_is_allowed_and_filename_path_is_sanitized(self):
        request = main.ChatRequest(conversation_id=self.conversation["id"], project_id=self.conversation["project_id"], attachments=[self.input(filename="../../private.png")])
        with patch.object(main.asyncio, "to_thread", inline_thread), patch.object(main, "_send_chat", return_value={"content": "I can see the image."}):
            asyncio.run(main.chat(request))
        loaded = conversations.get_conversation(self.conversation["id"], self.conversation["project_id"])
        self.assertEqual(loaded["messages"][0]["content"], "")
        self.assertEqual(loaded["messages"][0]["attachments"][0]["filename"], "private.png")
        self.assertEqual(loaded["title"], "Image message")

    def test_multiple_images_are_preserved_in_one_model_message(self):
        body = main.ChatRequest(conversation_id=self.conversation["id"], project_id=self.conversation["project_id"], message="Compare these", attachments=[
            self.input(filename="first.png", raw=png_bytes((255, 0, 0))),
            self.input(filename="second.png", raw=png_bytes((0, 0, 255))),
        ])
        with patch.object(main.asyncio, "to_thread", inline_thread), patch.object(main, "_send_chat", return_value={"content": "The first is red and the second blue."}) as send:
            asyncio.run(main.chat(body))
        content = send.call_args.args[0][0]["content"]
        self.assertEqual(sum(block.get("type") == "image_url" for block in content), 2)
        self.assertEqual(len(conversations.get_conversation(self.conversation["id"], self.conversation["project_id"])["messages"][0]["attachments"]), 2)

    def test_old_images_are_not_reloaded_into_model_history(self):
        body = main.ChatRequest(conversation_id=self.conversation["id"], project_id=self.conversation["project_id"], message="first turn", attachments=[self.input()])
        with patch.object(main.asyncio, "to_thread", inline_thread), patch.object(main, "_send_chat", return_value={"content": "A red image."}):
            asyncio.run(main.chat(body))
        for index in range(3):
            conversations.append_user_message(self.conversation["id"], f"later text turn {index}")
        history = conversations.model_history(self.conversation["id"], recent_tail_messages=1)
        self.assertIsInstance(history[0]["content"], str)
        self.assertIn("omitted from this recent context", history[0]["content"])
        loaded = conversations.get_conversation(self.conversation["id"], self.conversation["project_id"])
        self.assertEqual(len(loaded["messages"][0]["attachments"]), 1)

    def test_corrupt_and_mismatched_images_are_rejected(self):
        with self.assertRaises(main.HTTPException) as corrupt:
            main._validated_image(self.input(raw=b"not an image"))
        self.assertEqual(corrupt.exception.status_code, 422)
        with self.assertRaises(main.HTTPException) as mismatch:
            main._validated_image(self.input(media_type="image/jpeg"))
        self.assertEqual(mismatch.exception.status_code, 422)

    def test_oversized_and_unsupported_image_types_are_rejected(self):
        large = b"x" * (main.MAX_IMAGE_BYTES + 1)
        with self.assertRaises(main.HTTPException) as oversized:
            main._validated_image(self.input(raw=large))
        self.assertEqual(oversized.exception.status_code, 413)
        with self.assertRaises(main.HTTPException) as unsupported:
            main._validated_image(self.input(media_type="image/gif"))
        self.assertEqual(unsupported.exception.status_code, 422)

    def test_excessive_dimensions_and_attachment_count_are_rejected(self):
        huge_dimensions = png_bytes(size=(main.MAX_IMAGE_DIMENSION + 1, 1))
        with self.assertRaises(main.HTTPException) as dimensions:
            main._validated_image(self.input(raw=huge_dimensions))
        self.assertEqual(dimensions.exception.status_code, 413)
        with self.assertRaises(Exception):
            main.ChatRequest(conversation_id=self.conversation["id"], attachments=[self.input() for _ in range(6)])

    def test_invalid_attachment_reference_and_other_project_are_blocked(self):
        raw = png_bytes()
        attachment_id, storage_name, path = conversations.create_attachment_file(raw, "image/png")
        message = conversations.append_user_message_with_attachments(self.conversation["id"], "image", [{
            "id": attachment_id, "filename": "design.png", "media_type": "image/png", "storage_name": storage_name, "size": len(raw),
        }])
        self.assertIsNotNone(message)
        self.assertIsNone(conversations.get_attachment(attachment_id, self.conversation["id"], "22222222-2222-4222-8222-222222222222"))
        self.assertIsNone(conversations.get_attachment("99999999-9999-4999-8999-999999999999", self.conversation["id"], self.conversation["project_id"]))
        response = main.get_conversation_attachment(self.conversation["id"], attachment_id, self.conversation["project_id"])
        self.assertEqual(response.body, raw)
        self.assertEqual(response.media_type, "image/png")
        self.assertTrue(path.exists())
        self.assertTrue(conversations.delete_conversation(self.conversation["id"], self.conversation["project_id"]))
        self.assertFalse(path.exists())

    def test_chat_request_requires_text_or_an_image(self):
        with self.assertRaises(Exception):
            main.ChatRequest(conversation_id=self.conversation["id"], message=" ")


if __name__ == "__main__":
    unittest.main()
