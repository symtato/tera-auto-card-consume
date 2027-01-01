# Auto Card Consume

TERA Toolbox module for TERA Ascendant: consume whole card fragment
stacks without the quantity dialog.

## Quick start

1. Install to Toolbox mods (below), start Toolbox, then launch TERA.
2. Automatic consumption is on by default from here:
   - `/8 eat` — auto-consume card stacks as they appear in your
     inventory (on by default; `/8 eat off` to stop; persists across
     restarts), or
   - `/8 eatcards` — consume every card stack now
- `/8 cardbox` — open all card boxes in inventory (same as clicking [Open All]) — consume every card stack in your inventory now.
3. `/8 autocard ui` — in-game settings window — adjust your preferences for the mod in the
   settings window (or click [Click Here] in the login message).

All 589 Ascendant card fragment ids and names are baked in, no
setup. On login, proxy chat tells you whether auto-consume is on or
off, followed by a clickable [Click Here] line that opens the settings window. Rare (blue) stacks are never eaten silently: the module asks
first in proxy chat with clickable [Yes] [No] links (typed
`/8 rare yes` or `/8 rare no` also works). You can turn the rare
card Yes/No prompt off in `/8 autocard settings`.

Quiet mode silences all proxy-chat output except lines with a
clickable link ([Yes]/[No], [Open All], [Click Here]) and replies
to commands you type yourself. "Log to Toolbox log" (off by
default) controls everything the mod writes to the Toolbox log,
including the full collection export at login.

## Status

Core features verified working in game on TERA Ascendant
(2026-12-14), including the colored Yes/No and Enable/Disable buttons
(2026-12-15). The combat-wait behavior added in v1.2.14 is built on a
combat flag verified across captures from two classes; the deferred
consume itself is mock-tested and awaiting an in-game confirmation.

All 589 Ascendant card fragment item ids are baked in
(`card-fragments.json`, extracted 2026-12-13 from the Ascendant item
database), so no setup or learning is needed for fragments. Packet
definition versions are auto-detected at load (Ascendant: `S_ITEMLIST`
v4, `C_USE_ITEM` v3).

The quantity dialog is purely client-side — right-click sends no packet
(the 62-byte opcode 30152 in debug logs is the hover tooltip request) —
so the dialog cannot be intercepted. Instead, `eat`/`auto` bypass it
entirely by constructing the `C_USE_ITEM` packet itself (gameId, item,
amount, position) — no item needs to be used manually first.

## How it works

The quantity from the dialog lands in the `amount` field of `C_USE_ITEM`.
When the used item is a known card, the module rewrites `amount` to the
full stack size (tracked from `S_ITEMLIST`), capped at exactly what the
collection still needs when the count is known, before the packet
reaches the server.

Rarity comes from the id series, verified against the Ascendant item
database: base series (300xxx, 310xxx, ...) common, +1000 uncommon,
+2000 rare. Auto-consume and `/8 eatcards` eat common and uncommon
stacks immediately, but hold rare stacks and ask in proxy chat.
Click [Yes] to eat that stack or [No] to keep it (or type
`/8 rare yes` / `/8 rare no`);
No keeps it and doesn't
ask again for it this session. Manually right-click consuming a rare
yourself is never prompted. Turn off "Ask before consuming rare stacks" in the settings
(`/8 autocard settings` or `/8 autocard ui` — in-game settings window) to eat rares silently;
`confirmRare` in `config.json` sets the fresh-install default.

The server rejects a consume larger than the collection still needs
(a 19/20 collection refuses a stack of 5 outright). The module
loads the full collection list the server sends at login and learns
count updates whenever a consume lands, persists counts across
restarts, and
from then on eats exactly the amount still needed and skips
completed (20/20) cards entirely, including capping manual
right-click consumes. For a card whose count it has never seen
update, after two failed full-stack attempts it switches to
consuming 1 at a time until the stack is gone or the collection
completes, which also teaches it the count.

The server also rejects consumes in combat, so eating waits combat
out instead of burning its retry attempts: approve a rare stack
mid-fight and proxy chat says it will consume when out of combat,
then it eats on its own once you're clear (checked every 2 seconds).
Auto-consume and `/8 eatcards` defer the same way.

## Install

1. Close TERA Toolbox.
2. Copy this folder into `<Toolbox>\mods\` as `auto-card-consume`
   (rename it if the ZIP extracted as `tera-auto-card-consume-main`;
   the folder name should stay stable across updates).
3. Start Toolbox and launch TERA through it.

## First run

There is no setup step: the module builds its own item-use packets,
so eating and box opening work immediately at login. Then:

- `/8 eat` — consume card stacks automatically as they appear in
  inventory (on by default; persists across restarts; `/8 eat off`
  to stop)
- `/8 eatcards` — consume every card stack in inventory, no dialogs

`/8 autocard learn` remains as a fallback for anything not in the baked
list (for example complete cards): type it, consume one manually, and
the id is saved to `module_settings.json` automatically. Learn mode
refuses item ids outside the card fragment range (300000-369999), so a
stray non-card can't be learned by accident.

## Settings UI

`/8 autocard settings` prints the same settings into proxy chat,
each with clickable [Enable] / [Disable] buttons — no
alt-tab needed. In Toolbox GUI mode, `/8 autocard ui` — in-game settings window opens a
custom window in front of the game with three tabs: Settings (all
toggles), Session Stats (cards consumed this session, grouped by
category), and About (every command and alias). Turning chat colors
off plain-texts the rarity word, the gold "complete", and the
green/red Yes/No and Enable/Disable buttons.
Changes apply immediately and persist. In console mode the commands
below cover the same settings.

## Commands

You only need two commands: `/8 eat` and `/8 eatcards` (see Quick
start). Everything below is optional — the full `/8 autocard ...`
command set exists for status checks, debugging, and edge cases, and
none of it is necessary for normal use.

- `/8 eat` / `/8 eat off` — auto-consume stacks as they appear (on by default)
- `/8 eatcards` — consume all card stacks in inventory now
- `/8 autocard` — status
- `/8 autocard auto on` / `auto off` — auto-consume stacks as they appear (alias: `/8 eat`, `/8 eat off`)
- `/8 autocard eat` — consume all card stacks in inventory now (alias: `/8 eatcards`)
- `/8 autocard on` / `off` — enable/disable
- `/8 autocard settings` — print all settings in proxy chat with clickable [Enable] / [Disable] buttons
- `/8 autocard ui` — in-game settings window — open the settings window (Toolbox GUI mode)
- `/8 rare yes` / `/8 rare no` — answer a rare-stack prompt by typing instead of clicking
- `/8 autocard learn` — record the next used item's id as a card
- `/8 autocard cards` — list known card item ids
- `/8 autocard forget <id>` / `forget all` — remove learned card ids
- `/8 autocard debug [seconds]` — raw packet capture (30s default;
  `/8 autocard debug 60` for a minute). Auto-consume pauses during
  the capture and restores itself after — no need to `/8 eat off`
  first. Packets containing several known card ids are flagged
  `COLLECTION CANDIDATE`, packets naming even one known card (such as
  the hover tooltip response) are flagged `CARD PACKET`, and those plus any large server
  packet are
  logged in full (chunked hex, nothing truncated); routine traffic
  is one short opcode/bytes line, so the Toolbox log stays pasteable.
  This is how the collection-count packets were found; it remains
  as a fallback if a future patch moves their opcodes.
- `/8 autocard debuglogin` — arm the raw capture automatically on
  next module load, to catch packets sent during login.

## Logging

Every stack's fate is shown in the in-game proxy chat and written
to the Toolbox log:

- `Consumed 9x Card Fragment - Rainbow Anemone (Common) — collection 20/20, complete` — stack left inventory
  after a consume
- `Failed to consume 5x Card Fragment - Kaidun (310007, Common) after 5
  attempts ...` — consume kept failing (a menu such as the card chest
  opening sequence was blocking it, the set is already complete, or the
  stack is no longer there). Auto mode retries every 5 seconds up to 5
  attempts per stack, then gives up on that stack; `/8 eatcards`
  resets the cap and retries manually. If a full-stack consume fails
  twice — for example a 19/20 collection rejecting a stack larger
  than the 1 it still needs — the module switches to consuming 1 at
  a time until the stack is gone or the collection completes.
- `Stack 5x Card Fragment - Kaidun (310007, Common) no longer in inventory
  (consumed or removed); dropping it from tracking.` — a stack the
  module tried to eat vanished from a fresh inventory dump.

Stacks that overshoot a completion report the leftovers (`— 3 fragment(s) left over`), and stacks for already-completed cards are flagged once per session instead of being silently skipped. Switching characters resets the mod's inventory tracking, so the previous character's stacks never linger. At login, the full collection is exported to the Toolbox log (not chat), grouped by card type and alphabetical within each group, one line per card with all rarities, e.g. `Akalath Travan (Monster) Common 7/20, Uncommon 16/20, Rare 0/20`, plus per-rarity totals.

Chat shows the card name, rarity, and collection progress after the consume, e.g. `Consumed 5x Card Fragment - Legate Mureksark (Common) — collection 15/20`. The Toolbox log keeps the item id too. The consumed line waits up to 2.5 seconds for the server's count update, so the number shown is server-confirmed; if no update arrives in time, the line shows the predicted count marked `(unconfirmed)`. An `(unconfirmed)` line (or a collection window that looks stale after a completion) usually means the game UI missed the update — relogging the character forces a resync.

## Config

`config.json`:

- `enabled` — start enabled (only used until the on/off command saves a
  preference to `module_settings.json`)
- `debug` — log every `C_USE_ITEM`
- `confirmRare` — fresh-install default for asking before
  auto-consuming rare (blue) card stacks (default `true`); a saved
  settings choice always wins. Answer by clicking [Yes] / [No] or
  typing `/8 rare yes|no`. No means not asked again for that stack
  this session.
- `autoEat` — fresh-install default for auto-consume (default
  `true`). A player's saved `/8 eat` / `/8 eat off` choice always
  wins over this; it only decides the very first run.
- `cardIds` — optional pre-seeded item template ids treated as cards;
  ids learned in game are saved separately in `module_settings.json`
- `versions` — preferred packet definition versions; the module falls
  back through other versions automatically if these don't exist in
  your Toolbox build
- `autoRetryMs` — auto-mode retry sweep interval (default 5000)

Card boxes: when Card Fragment boxes (69000-69004 and 69009-69025 (69005-69008 are trade tokens, excluded), Partner 208099/208100) appear in inventory, proxy chat offers a purple [Open All] link (setting: Ask to open all card boxes, on by default). Clicking opens every box with the gacha window suppressed, re-firing on loot events; stops when boxes run out or the game reports it cannot continue (including inventory full). Prompted once per batch. When a box type runs out mid-run, the opener moves on to the next type even if the inventory map still shows the exhausted stack. Ghost stacks the server silently refuses are capped per contract and purged on finish so [Open All] re-arms for the next batch; the try cap resets for each new contract, type, and run.
