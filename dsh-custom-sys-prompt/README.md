# Custom System Prompt (`dsh-custom-sys-prompt`)

A Settings panel and Host system-prompt plugin for DeepSeek Harness that previews each agent mode's assembled system prompt and appends literal, mode-specific instructions for new and resumed sessions. It also declares a custom **Agent** mode, whose system prompt is exactly what the editor supplies for it.

## The bundled mode

The bundle ships two patch files. `cordis.patch.yml` mounts the editor itself; `presets/custom.patch.yml` declares the `custom` preset (display name **Agent**, roster order `1.5`, right after Standard).

The Agent mode is _gated_: its first row is `dsh-custom-sys-prompt/gate`. The Host half publishes the mode's text as the `custom_system_prompt` prompt variable, resolved for each assembly from the Agent's live composition and the plugin's current config; the gate renders that resolved value as the only section and drops every other contribution: harness identity, tool guidance, plan policy, and file-reference guidance. With no editor text the request carries no system prompt; with text, that text is the entire system prompt. The gate renders the mode's `prompts.custom` entry.

### Agent

Agent preset is a copy of the shipped `standard` preset's plugin list at the time of creation of this plugin, with an empty default system prompt. Every standard tool, skill, plan mode, compaction, and delegation row from standard mode stays.

## What it shows

Under the **Custom System Prompt** row on the Plugins page, the configuration view displays three cards:

1. **Agent mode** — A theme-styled mode picker (`HarnessSelect`, with a native `<select>` fallback inside a React error boundary) listing every registered agent preset from `agentPresets.list()`, by name only.
2. **Existing system prompt** — A read-only preview assembled on the Host by calling `/prompt-editor/preview?preset=<id>`. The Host acquires the preset's standing scope and calls `systemPrompt.assemble()` without creating a Session or Agent, fills default `provider` and `model` template variables when available, and reports section counts plus any unresolved `{{variable}}` placeholders.
3. **Additional instructions for this mode** — An editor for the literal text appended after all first-party system-prompt sections for the selected mode. If a mode uses a single monolithic complete prompt (`likelyComplete`), the editor card is hidden with an explanatory note.

For a gated mode the preview shows no base sections, because the gate drops them at that scope too; the gate's kept section only exists once an Agent is created. The editor's text box is the source of truth for what the model receives.

## Limits

- The read-only preview shows `systemPrompt` sections only; tool schemas and dynamic turn/runtime context injected outside `systemPrompt` are not part of the preview.
- Changes apply to newly created or resumed sessions (and blank sessions that switch presets); already-running turns keep the prompt captured when their Agent was created.
- The Agent mode's plugin list is a copy of the shipped `standard` preset. A DSH upgrade that adds or changes a row there is not reflected automatically.
- UI copy is provided in English and Chinese (`en` and `zh`).
