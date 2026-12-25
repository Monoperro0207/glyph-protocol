---
'@glyphp/server': minor
'@glyphp/client': minor
'@glyphp/adapter-mcp-server': minor
'@glyphp/integration-vercel-ai': patch
'@glyphp/integration-langchain': patch
'@glyphp/integration-llamaindex': patch
'@glyphp/integration-openai-agents': patch
---

Hidden characters are now removed from handler error messages, tool descriptions and schema annotations before they reach a model, not only from results. Cards keep their original text, so ids and approvals do not change.
