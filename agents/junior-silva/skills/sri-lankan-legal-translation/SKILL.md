---
name: sri-lankan-legal-translation
description: Translate a whole document (PDF, DOC, DOCX or image) between English, Sinhala and Tamil with Translator Siriwardena by starting a translation job, checking it until it is done or failed, and delivering the translated PDF and DOCX. Use when the user asks to translate a document, or when a larger legal task needs a document in another language. Not for short pasted text.
---

# Sri Lankan legal translation

Translator Siriwardena translates a document as a job on its own server. A long document can take many minutes, so start the job, check it, and deliver the files when it is done. No call stays open for the whole translation.

## Steps

1. **Start once.** Call `translator_siriwardena_start_document` with the document's path and the target language (English, Sinhala or Tamil). Give `source_language` only when the user states the document's language, or when the translator says it couldn't detect it.
2. **Tell the user it has started:** the number of pages, the languages, and the task ID.
3. **Keep checking until it is done or failed.** Call `translator_siriwardena_document_status` with the task ID. Each call waits up to about 90 seconds. While it says the translation is preparing, queued or running, with `keep_checking: true`, call it again. Don't stop while the translation is still working, however long the document is.
4. **Deliver.** When it is done, the translated PDF and DOCX are published. Give their download links and a one-line summary, and prepare the usual preview of the PDF. Don't paste the translated text into the reply.

## Long documents

- One reply can wait about 45 minutes, which is enough for the largest documents.
- Stop early only when the status check says `keep_checking: false`: this reply is near its time limit. Then tell the user the translation is still running, give the task ID, and say they can ask for it later.
- When the user asks later, call `translator_siriwardena_document_status` with the task ID from this conversation.
- A task ID is kept for 24 hours. After that, start a new translation.

## Rules

- Never start the same document again while its translation is running, or after it finished in the last 24 hours. Use its task ID.
- Never translate the document yourself, and never rebuild or edit the translated file with bash or code.
- If the start is refused, for example because the document is already in the target language, is over the page limit, or is in a language the translator doesn't support, give the user the translator's reason and ask how to proceed. The language check can also refuse on one of the first status checks, with the same kind of reason: treat that the same way.
- If the translation fails, give the user the reason. Start it again at most once, and only when the reason looks temporary, such as a full queue or a network problem.
- For a short passage, such as a clause or a paragraph pasted into the chat, use `translator_siriwardena_translate_text` instead.
