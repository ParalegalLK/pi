// For the tests: a data folder with two users' chats, as the bridge makes them, and a way to run a tool in one.
// Import it before the code under test, which reads the data folder's place when it's loaded.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

export const root = await mkdtemp(path.join(os.tmpdir(), "de-saram-test-"));
Object.assign(process.env, {
	JUNIOR_DE_SARAM_DATA_ROOT: root,
	JUNIOR_DE_SARAM_CATALOG_ROOT: path.join(root, "private-wiki"),
	JUNIOR_DE_SARAM_ARTIFACT_SECRET: "test-artifact-secret-0123456789abcdef",
	JUNIOR_DE_SARAM_PUBLIC_URL: "http://127.0.0.1:8160",
	DS_IDENTITY_SECRET: "test-identity-secret-0123456789abcdef",
});
delete process.env.DS_NATIVE_DEV;
const { createChatFolders, resolveChatScope, runInChat } = await import("../../../bridge/core/chat-scope.mjs");
after(() => rm(root, { recursive: true, force: true }));

export async function newChat(user = "a", id = "chat-0001") {
	const scope = resolveChatScope({ "x-librechat-user-id": user.repeat(24), "x-librechat-conversation-id": id }, {});
	return { ...scope, folders: await createChatFolders(scope) };
}

export const inChat = (chat, task) => runInChat(chat, task);
