# Sprite board (example plugin)

An example of a plugin page: its own HTML, opened from the menu bar (Sprites > Sprite board) in the conversation's
place. The page runs in the workbench's isolated pane, which has no network, no cookies and no access to your account. It
talks to the workbench only through `hc`:

- `hc.call("sprites.list_sprites")` asks the plugin's own tool server (`server.mjs`) for the images under `assets/`.
- `hc.state` keeps the last count in your account.
- `hc.compose(text)` puts a request in the message box for you to send.

The page and the tool server are code, so each computer asks you to confirm them before anything runs.

## Install

From the folder that holds this one, with the bridge version the workbench shows (2.32.0 or later):

```
npx -y https://hearthcade.com/acp/hearthcade-acp-<version>.tgz plugin add ./sprite-board
```
