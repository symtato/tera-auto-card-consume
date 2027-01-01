'use strict';

// Auto Card Consume — TERA Toolbox network module.
//
// Goal: right-click a card stack in your inventory and consume the whole
// stack, without the quantity dialog slowing you down.
//
// How it works (v0.3):
//   The quantity you pick in the dialog ends up in the `amount` field of
//   C_USE_ITEM. This module hooks that packet: when the item is a card
//   (template id listed in config.json -> cardIds), it rewrites `amount`
//   to the full stack size, tracked from S_ITEMLIST. Whatever quantity
//   you confirm, the server receives the whole stack.
//
//   Verified on Ascendant (2026-12-13): the quantity dialog is purely
//   client-side. Right-click sends no packet (the 62-byte opcode 30152
//   seen in debug logs is the hover tooltip request, dbid at offset 10),
//   so no network hook can intercept the click itself. Two ways around
//   the dialog:
//     /8 autocard eat        Consume every card stack in inventory now.
//     /8 autocard auto on    Consume card stacks automatically whenever
//                            they appear in inventory.
//   Both construct C_USE_ITEM packets themselves (gameId, id/dbid,
//   amount, position), staggered 150ms apart. No manual item use is
//   needed first; a captured real packet is only a fallback.
//
// Discovery tools:
//   /8 autocard debug   Arms a raw packet log (30s default, or
//                       /8 autocard debug 60). Auto-consume pauses for
//                       the capture and restores itself after, so counts
//                       cannot change mid-capture. Packets that look
//                       like card-collection data (several known card
//                       ids inside) and any large server packet are
//                       logged in full, chunked so nothing truncates;
//                       everything else is one opcode/bytes line, so
//                       the log stays pasteable.
//   /8 autocard learn   Toggles learn mode: the next item you use gets
//                       its template id added to cardIds and saved to
//                       module_settings.json automatically (Toolbox
//                       settings API), so it survives restarts with no
//                       config editing. cardIds in config.json still
//                       work as extra pre-seeded ids.

const config = require('./config.json');
// All 589 Ascendant card fragment item ids, extracted 2026-12-13 from
// https://ascendanttera.com/items/?category=Cards+%26+collectibles&type=Card+fragment
// Baked in so the mod works with zero setup; learn mode remains as a
// fallback for anything not in this list (e.g. complete cards).
const bakedData = require('./card-fragments.json');
const bakedCardIds = bakedData.ids;
const bakedCardNames = bakedData.names || {};
// Real fragment ids reused as clickable settings-panel buttons.
const panelButtonIds = bakedCardIds.filter((id) => id >= 360000).slice(0, 22);
const clickHereId = bakedCardIds.filter((id) => id >= 360000)[22];

module.exports = function AutoCardConsume(mod) {
    // Persistent state lives in Toolbox settings (module_settings.json,
    // enabled via options.settingsVersion in module.json). Fall back to
    // config.json alone if this Toolbox build has no settings API.
    const settings = (mod.settings && typeof mod.settings === 'object') ? mod.settings : null;
    if (settings && !Array.isArray(settings.cardIds)) settings.cardIds = [];
    const cardIds = new Set([...bakedCardIds, ...(config.cardIds || []), ...(settings ? settings.cardIds : [])]);
    let enabled = settings && typeof settings.enabled === 'boolean'
        ? settings.enabled
        : config.enabled !== false;

    function persist() {
        if (!settings) return false;
        settings.enabled = enabled;
        // During a debug capture autoEat is temporarily paused; never
        // persist that pause as the user's preference.
        settings.autoEat = rawPausedAutoEat === null ? autoEat : rawPausedAutoEat;
        settings.confirmRare = confirmRare;
        settings.collectionExport = collectionExport;
        settings.leftoverReporting = leftoverReporting;
        settings.quietMode = quietMode;
        settings.loginMessage = loginMessage;
        settings.chatColors = chatColors;
        settings.askOpenBoxes = askOpenBoxes;
        settings.toolboxLog = toolboxLog;
        settings.debugLogging = debug;
        // Only learned/extra ids go to settings; the 589 baked-in
        // fragment ids already ship in card-fragments.json.
        const baked = new Set(bakedCardIds);
        settings.cardIds = [...cardIds].filter((id) => !baked.has(id));
        settings.collectionCounts = Object.fromEntries(collectionCounts);
        try {
            if (typeof mod.saveSettings === 'function') mod.saveSettings();
            return true;
        } catch (err) {
            log('Could not save settings:', err && err.message ? err.message : err);
            return false;
        }
    }
    let debug = settings && typeof settings.debugLogging === 'boolean' ? settings.debugLogging : !!config.debug;
    // On by default; config.json autoEat sets the fresh-install
    // default, a saved /8 eat choice always wins over config.
    let autoEat = settings && typeof settings.autoEat === 'boolean'
        ? settings.autoEat
        : config.autoEat !== false;
    let useTemplate = null; // last real C_USE_ITEM event, fallback replay
    let myLoc = null; // {loc, w} from spawn/location, for built packets
    try {
        mod.hook('S_SPAWN_ME', 3, (event) => { myLoc = event; });
        mod.hook('C_PLAYER_LOCATION', 5, (event) => { myLoc = event; });
    } catch (e) { /* location hooks unavailable; template fallback */ }
    // Construct C_USE_ITEM from scratch (Rootbeer mod technique,
    // 2026-12-27): gameId + id + amount + loc/w + unk4, no dbid,
    // no pre-use of an item needed. Captured template is fallback.
    function buildUsePacket(id, dbid, amount) {
        if (myLoc && mod.game && mod.game.me && mod.game.me.gameId) {
            return {
                gameId: mod.game.me.gameId,
                id, dbid: dbid || 0n, amount,
                loc: myLoc.loc, w: myLoc.w, unk4: true,
            };
        }
        if (useTemplate) return Object.assign({}, useTemplate, { id, dbid: dbid || 0n, amount });
        return null;
    }
    function canUseItem() { return !!(myLoc || useTemplate); }
    let useVersion = 3; // replaced by the version that actually hooks
    let eating = false;
    let autoTimer = null;
    const stackTimers = new Set();

    function cancelEating() {
        clearTimeout(autoTimer);
        for (const timer of stackTimers) clearTimeout(timer);
        stackTimers.clear();
        eating = false;
    }

    function setEnabled(on) {
        enabled = on;
        if (!on) {
            cancelEating();
            stopBoxes('mod disabled');
        }
    }
    const sentDbids = new Map(); // dbid -> {at, tries}; expires so failed consumes retry, capped
    const retryMs = (config.autoRetryMs || 2000);
    let learnNext = false;
    let rawHook = null;
    let rawTimer = null;
    let rawPausedAutoEat = null; // autoEat value to restore after a capture
    const rarePrompted = new Set(); // dbids with a pending rare prompt
    const completeReported = new Set(); // dbids already flagged as completed-card leftovers
    const rarePending = []; // dbids awaiting a Yes/No, oldest first
    const rareDeclined = new Set(); // dbids the player said No to
    const rareApproved = new Set(); // dbids the player said Yes to
    // Collection counts learned from the server's count-update packet
    // (opcode 38933: item id + new count, captured 2026-12-14).
    // Persisted, so exact-amount eating survives restarts; the
    // amount-1 fallback still covers cards never seen update.
    const collectionCounts = new Map(
        Object.entries((settings && settings.collectionCounts) || {})
            .map(([id, count]) => [Number(id), count]));
    let confirmRare = settings && typeof settings.confirmRare === 'boolean'
        ? settings.confirmRare
        : config.confirmRare !== false;
    let collectionExport = !settings || settings.collectionExport !== false;
    let leftoverReporting = !settings || settings.leftoverReporting !== false;
    let quietMode = !!(settings && settings.quietMode);
    let commandReplyUntil = 0; // quiet mode exempts replies to typed commands
    let loginMessage = !settings || settings.loginMessage !== false;
    let chatColors = !settings || settings.chatColors !== false;
    let askOpenBoxes = !settings || settings.askOpenBoxes !== false;
    let toolboxLog = !!(settings && settings.toolboxLog); // off by default (Brotato, 2026-12-17)

    // dbid (string) -> { id, amount } for inventory container 0.
    const inventory = new Map();

    const versions = Object.assign(
        { C_USE_ITEM: 3, S_ITEMLIST: 4 },
        config.versions || {}
    );
    // Ascendant sends S_ITEMLIST v4; a stale config pinning v6 hooks
    // the wrong definition and inventory amounts go stale (failed
    // consumes, empty session stats, 2026-12-18). Never trust it.
    versions.S_ITEMLIST = 4;

    function log(...args) {
        if (toolboxLog) mod.log('[autocard]', ...args);
    }

    function message(text, quietable) {
        // Proxy chat stays clean: strip the item id from card labels
        // ("(310014, Common)" -> "(Common)"). The Toolbox log keeps
        // the full text with id for debugging.
        let chatText = text.replace(/ \(\d+, /g, ' (');
        if (chatColors) {
            chatText = chatText
                .replace('(Uncommon)', '(<font color="#7CFC00">Uncommon</font>)')
                .replace('(Rare)', '(<font color="#4DA6FF">Rare</font>)')
                .replace('(Superior)', '(<font color="#FFA500">Superior</font>)')
                .replace(/, complete(?![a-z])/, ', <font color="#FFD700">complete</font>');
        }
        // Clickable Yes/No and Enable/Disable via fake item links
        // (technique from Yet-Another-Relog-Mod): clicking sends
        // C_REQUEST_NONDB_ITEM_INFO with the sentinel item id, which
        // the hook below intercepts as the answer. The chat-colors
        // setting controls the font tags; links stay clickable either way.
        // Font color goes OUTSIDE the link, never inside: colored
        // link text makes the whole chat line vanish in game
        // (Brotato's catch, 2026-12-14). YARM wraps the whole
        // ChatLinkAction in the font tag, which renders fine.
        const link = (id, label, color) => {
            const inner = `<ChatLinkAction param="1#####${id}@-1@Hail">[${label}]</ChatLinkAction>`;
            return chatColors ? `<font color="${color}">${inner}</font>` : inner;
        };
        chatText = chatText
            .replace('[Yes]', link(54270001, 'Yes', '#7CFC00'))
            .replace('[No]', link(54270002, 'No', '#FF6B6B'))
            .replace('[Click Here]', link(clickHereId, 'Click Here', '#B266FF'))
            .replace('[Open All]', link(54270004, 'Open All', '#B266FF'))
            .replace(/\[Enable:(\d+)\]/g, (m, i) => link(panelButtonIds[Number(i) * 2], 'Enable', '#7CFC00'))
            .replace(/\[Disable:(\d+)\]/g, (m, i) => link(panelButtonIds[Number(i) * 2 + 1], 'Disable', '#FF6B6B'));
        // Quiet mode silences everything except lines carrying a
        // clickable link the player may need to act on.
        const hasLink = /\[(Yes|No|Open All|Click Here|Enable:\d+|Disable:\d+)\]/.test(text);
        if (!(quietMode && !hasLink && Date.now() > commandReplyUntil) && mod.command && mod.command.message) mod.command.message(chatText);
        log(text);
    }

    // Hook with definition-version fallback: private-server Toolbox
    // builds ship different .def versions per patch (Ascendant has no
    // S_ITEMLIST v6, for example). Try the configured version first,
    // then walk down until one sticks, and log which version won.
    function hookAnyVersion(name, preferred, callback) {
        const candidates = [...new Set([preferred, 7, 6, 5, 4, 3, 2, 1, 14, 13, 12, 11, 10, 9, 8])];
        let lastError = null;
        for (const version of candidates) {
            try {
                const handle = mod.hook(name, version, callback);
                log(`Hooked ${name} definition v${version}`);
                return { handle, version };
            } catch (err) {
                lastError = err;
            }
        }
        throw lastError || new Error(`No definition version worked for ${name}`);
    }

    // --- Inventory tracking -------------------------------------------------
    // S_ITEMLIST arrives in batches (first/more flags). We merge entries;
    // amount 0 means the slot was emptied.
    let batchSeen = null; // dbids seen in the current full-dump batch
    let pendingLoginReset = false; // S_LOGIN seen: next inventory batch is a (possibly different) character's
    hookAnyVersion('S_ITEMLIST', versions.S_ITEMLIST, (event) => {
        log(`S_ITEMLIST container=${event.container} first=${event.first} more=${event.more} items=${(event.items||[]).length}`);
        if (event.container !== 0) return; // 0 = inventory
        if (pendingLoginReset && event.first) {
            // Character (re)login: drop the previous character's stacks
            // before merging this batch, or a small alt inventory fails
            // the coverage guard below and the old character's card/box
            // stacks linger as ghosts (mock-reproduced 2026-12-18).
            // Applied on the first batch after S_LOGIN rather than at
            // S_LOGIN itself, so packet order cannot wipe a fresh dump.
            inventory.clear();
            sentDbids.clear();
            rarePrompted.clear();
            rareDeclined.clear();
            rareApproved.clear();
            rarePending.length = 0;
            // Box state is per-character too: stale current/exhausted
            // from the previous character made [Open All] chase ghost
            // counts after a switch (reported 2026-12-30).
            boxPrompted = false;
            exhaustedBoxIds = new Set();
            currentBoxId = 0;
            gachaContract = 0;
            lastContract = 0;
            expectedCancels = 0;
            contractTries = 0;
            boxUseTries = 0;
            completeReported.clear();
            boxPrompted = false;
            exhaustedBoxIds = new Set();
            pendingLoginReset = false;
        }
        if (event.first) batchSeen = new Set();
        for (const item of event.items || []) {
            const key = String(item.dbid);
            if (batchSeen) batchSeen.add(key);
            if (!item.amount) { noteStackGone(key, inventory.get(key), true); inventory.delete(key); }
            else {
                const prevStack = inventory.get(key);
                if (prevStack && item.amount < prevStack.amount && sentDbids.has(key)) {
                    const eaten = prevStack.amount - item.amount;
                    const sentEntry = sentDbids.get(key);
                    const before = sentEntry && sentEntry.countBefore !== undefined
                        ? sentEntry.countBefore : collectionCounts.get(item.id);
                    const leftover = leftoverReporting && before !== undefined && before + eaten >= 20
                        ? ` — ${item.amount} fragment(s) left over` : '';
                    reportConsumed(item.id, eaten, sentEntry, leftover);
                    // Partial consume reported; the leftover stack
                    // must not report again as consumed when it later
                    // leaves the map (log 2026-12-30: 4x confirmed,
                    // then leftover 6x unconfirmed).
                    if (sentEntry) sentEntry.reported = true;
                    // Progress: reset the attempt cap so amount-1 mode
                    // keeps eating one at a time until the stack is gone
                    // or the collection completes (then attempts fail and
                    // the cap stops it). Failure count stays, so it
                    // remains in amount-1 mode for this stack.
                    const sent = sentDbids.get(key);
                    sent.tries = 0; sent.gaveUp = false; sent.at = 0;
                    if (enabled && autoEat && canUseItem()) {
                        clearTimeout(autoTimer);
                        autoTimer = setTimeout(eatAll, 100);
                    }
                }
                inventory.set(key, { id: item.id, dbid: item.dbid, amount: item.amount });
            }
        }
        if (batchSeen && !event.more) {
            // Only purge phantoms on a plausibly-full dump. Partial
            // batches (loot updates during box opening) carry just the
            // changed slots; purging on those wiped live box stacks
            // from the map (reported 2026-12-18). Size alone is not
            // enough: a big loot update can touch 20+ slots while
            // still being partial, so also require the batch to cover
            // most of the stacks we already know about.
            // Full dumps cover most known stacks; partial loot batches
            // don't. But a stack we sent a consume for is always
            // reconciled when a batch omits it: if several stacks are
            // eaten between dumps, coverage can dip under 80% and the
            // eaten stacks would linger as ghosts, retrying and never
            // reporting (mock-reproduced 2026-12-18, 18 -> 14 in one
            // dump). Never-sent stacks keep the coverage protection.
            const fullDump = batchSeen.size >= inventory.size * 0.8;
            for (const key of [...inventory.keys()]) {
                if (!batchSeen.has(key) && (fullDump || sentDbids.has(key))) {
                    noteStackGone(key, inventory.get(key), true);
                    inventory.delete(key);
                }
            }
            batchSeen = null;
        }
        if (enabled && autoEat && canUseItem() && !openingBoxes) {
            clearTimeout(autoTimer);
            autoTimer = setTimeout(eatAll, 250);
        }
        checkBoxes();
    });

    // --- The consume hook ---------------------------------------------------
    useVersion = hookAnyVersion('C_USE_ITEM', versions.C_USE_ITEM, (event) => {
        if (!event.$fake) useTemplate = Object.assign({}, event);
        if (debug || learnNext) {
            log('C_USE_ITEM', JSON.stringify({
                id: event.id,
                dbid: event.dbid,
                amount: event.amount,
                stack: inventory.get(String(event.dbid)) || null,
            }, (_, value) => typeof value === 'bigint' ? value.toString() : value));
        }

        if (learnNext) {
            learnNext = false;
            // Guard: card fragments live in the 300000-369999 range.
            // Refusing anything else stops a stray brooch (98662,
            // learned 2026-12-14) from being auto-eaten forever.
            if (event.id < 300000 || event.id > 369999) {
                message(`Not learning item ${event.id}: outside the card fragment id range (300000-369999), so it is not a card.`);
                return;
            }
            cardIds.add(event.id);
            message(persist()
                ? `Learned card item id ${event.id} and saved it. It will still be known after a restart.`
                : `Learned card item id ${event.id} for this session. Settings saving is unavailable, so add it to cardIds in config.json to keep it.`);
            return; // let this first use go through untouched
        }

        if (!enabled) return;
        if (!cardIds.has(event.id)) return;

        const stack = inventory.get(String(event.dbid));
        if (!stack || stack.amount <= event.amount) return;
        const known = collectionCounts.get(event.id);
        const target = known !== undefined
            ? Math.min(stack.amount, 20 - known)
            : stack.amount;
        if (target <= event.amount) return;

        if (debug) log(`Rewriting amount ${event.amount} -> ${target} for item ${event.id}`);
        event.amount = target;
        return true; // pass modified packet
    }).version;

    // --- Consume logging ----------------------------------------------------
    // Rarity by id series, verified against the Ascendant item
    // database: base series common, +1000 uncommon, +2000 rare,
    // +3000 superior (Brotato, 2026-12-16).
    function cardRarity(id) {
        const series = Math.floor(id / 1000) % 10;
        return series === 3 ? 'Superior'
            : series === 2 ? 'Rare'
            : series === 1 ? 'Uncommon' : 'Common';
    }
    // Category by id range, from the Ascendant item database layout.
    function cardLabel(id) {
        const cat = id < 310000 ? 'Characters'
            : id < 320000 ? 'Monsters'
            : id < 330000 ? 'Gatherables'
            : id < 340000 ? 'Fish'
            : id < 360000 ? 'Locations'
            : 'Pets & Special';
        const name = bakedCardNames[String(id)];
        return name ? `Card Fragment - ${name} (${id}, ${cardRarity(id)})` : `Card Fragment ${id} (${cat}, ${cardRarity(id)})`;
    }

    // " — collection 15/20" (", complete" at 20), predicted from the
    // count known when the consume was sent, since the server's
    // count-update packet can arrive after the inventory change.
    function progressSuffix(id, eaten, sent) {
        const before = sent && sent.countBefore !== undefined
            ? sent.countBefore
            : collectionCounts.get(id);
        if (before === undefined) return '';
        const now = Math.min(20, before + eaten);
        return ` — collection ${now}/20${now >= 20 ? ', complete' : ''}`;
    }

    // Consumed lines wait for the server's count-update packet
    // (38933) so the number shown is server-confirmed, not just
    // predicted: a friend's completion read 20/20 in chat while the
    // game UI stayed at 10/20 until relog (2026-12-15). If no
    // packet arrives within 2.5s, fall back to the prediction
    // marked (unconfirmed).
    const pendingReports = new Map(); // id -> [{eaten, sent, leftover, timer}]
    const lastCountUpdate = new Map(); // id -> {count, at}

    const sessionStats = new Map(); // id -> fragments eaten this session
    function reportConsumed(id, eaten, sent, leftover) {
        sessionStats.set(id, (sessionStats.get(id) || 0) + eaten);
        pushUiState();
        const before = sent && sent.countBefore !== undefined
            ? sent.countBefore : collectionCounts.get(id);
        if (before === undefined) {
            message(`Consumed ${eaten}x ${cardLabel(id)}${leftover}`, true);
            return;
        }
        const expected = Math.min(20, before + eaten);
        const recent = lastCountUpdate.get(id);
        if (recent && Date.now() - recent.at < 3000 && recent.count >= expected) {
            message(`Consumed ${eaten}x ${cardLabel(id)} — collection ${recent.count}/20${recent.count >= 20 ? ', complete' : ''}${leftover}`, true);
            return;
        }
        const entry = { eaten, sent, leftover, timer: null };
        entry.timer = setTimeout(() => {
            const q = pendingReports.get(id) || [];
            const i = q.indexOf(entry);
            if (i >= 0) q.splice(i, 1);
            message(`Consumed ${eaten}x ${cardLabel(id)}${progressSuffix(id, eaten, sent)} (unconfirmed)${leftover}`, true);
        }, 2500);
        if (!pendingReports.has(id)) pendingReports.set(id, []);
        pendingReports.get(id).push(entry);
    }

    function confirmReports(id, count) {
        lastCountUpdate.set(id, { count, at: Date.now() });
        const q = pendingReports.get(id);
        if (!q || !q.length) return;
        const entry = q.shift();
        clearTimeout(entry.timer);
        message(`Consumed ${entry.eaten}x ${cardLabel(id)} — collection ${count}/20${count >= 20 ? ', complete' : ''}${entry.leftover}`, true);
    }

    // Called when a tracked stack leaves inventory: if we sent a consume
    // for it, that consume landed; if we never sent, it left some other
    // way (removed, traded, fused) and any pending retry is moot.
    function noteStackGone(key, item, confirmed) {
        const sent = sentDbids.get(key);
        // Inventory map may have lost the stack before this update;
        // fall back to what we sent so the consume still reports.
        if (!item && sent && sent.id) item = { id: sent.id, amount: sent.amount || 1 };
        if (sent && item && cardIds.has(item.id)) {
            if (confirmed && !sent.reported) reportConsumed(item.id, item.amount, sent, '');
            else message(`Stack ${item.amount}x ${cardLabel(item.id)} no longer in inventory (consumed or removed); dropping it from tracking.`);
        }
        sentDbids.delete(key);
    }

    // --- Eat: consume stacks without the dialog -----------------------------
    function promptRare(item) {
        const key = String(item.dbid);
        if (rarePrompted.has(key) || rareDeclined.has(key)) return;
        rarePrompted.add(key);
        rarePending.push(key);
        // admincommand links don't render clickable in Ascendant
        // proxy chat (verified 2026-12-14); fake item links do.
        // Typed /8 rare yes|no remains as a fallback.
        message(`Rare card stack: ${item.amount}x ${cardLabel(item.id)}. Consume it? [Yes] [No]`);
    }

    function cardStacks() {
        const now = Date.now();
        return [...inventory.values()].filter((item) => {
            if (!cardIds.has(item.id)) return false;
            if (collectionCounts.get(item.id) >= 20) {
                const key = String(item.dbid);
                if (leftoverReporting && !completeReported.has(key)) {
                    completeReported.add(key);
                    message(`Leftover stack: ${item.amount}x ${cardLabel(item.id)} — collection already 20/20, left in inventory.`);
                }
                return false;
            }
            if (confirmRare && (cardRarity(item.id) === 'Rare' || cardRarity(item.id) === 'Superior')
                && !rareApproved.has(String(item.dbid))) {
                promptRare(item);
                return false;
            }
            const sent = sentDbids.get(String(item.dbid));
            // Recently sent: assume in flight. Older than 2 retry cycles
            // and still in inventory means the consume failed (e.g. a
            // card chest menu was open) — allow a retry, but cap attempts
            // so a stale inventory entry can't spam the server forever
            // (the game replies "Nothing there." to phantom consumes).
            if (sent && sent.tries >= 5) {
                if (!sent.gaveUp) {
                    sent.gaveUp = true;
                    message(`Failed to consume ${item.amount}x ${cardLabel(item.id)} after 5 attempts (menu blocking, completed set, or stack no longer there). Giving up on this stack; /8 eatcards retries manually.`);
                }
                return false;
            }
            return !sent || now - sent.at > retryMs;
        });
    }

    // Combat flag from Brotato's captures 2026-12-15: opcode 51405
    // (player stat update), byte 254 flips 0->1 entering combat
    // and back to 0 leaving it, in all three captures (aggro-drop
    // skill x2, enemy despawn x1).
    let combatFlag = false;
    try {
        mod.hook('*', 'raw', (code, data, incoming, fake) => {
            if (fake || !incoming || code !== 51405 || !data || data.length <= 254) return;
            combatFlag = data[254] !== 0;
        });
    } catch (e) { /* raw hooks unavailable; game API fallback */ }

    function inCombat() {
        return combatFlag || !!(mod.game && mod.game.me && mod.game.me.inCombat);
    }

    function eatAll(manual, onlyDbid) {
        if (!enabled || (!manual && !autoEat) || openingBoxes) return; // never eat mid-box-opening
        // The server rejects consumes in combat; sending anyway
        // burns the attempt cap and the stack gets given up on
        // (reported 2026-12-14). Wait it out instead.
        if (inCombat()) {
            clearTimeout(autoTimer);
            autoTimer = setTimeout(() => eatAll(manual, onlyDbid), 2000);
            return;
        }
        if (manual) {
            // Manual eat is an explicit retry: clear attempt caps.
            for (const sent of sentDbids.values()) {
                // Reset the attempt cap, but keep the failure count so
                // the amount-1 fallback still engages for a nearly-full
                // collection.
                sent.tries = 0; sent.gaveUp = false; sent.at = 0;
            }
        }
        if (eating) return;
        if (!canUseItem()) {
            message('No location yet this session: move a step, then eat/auto will work.');
            return;
        }
        const stacks = cardStacks().filter((item) => !onlyDbid || String(item.dbid) === onlyDbid);
        if (!stacks.length) {
            if (!autoEat) message('No card stacks in inventory to consume.');
            else if ([...inventory.values()].some((item) => cardIds.has(item.id))) {
                // Stacks remain but were sent recently; if they are still
                // here next sweep, the consume failed and we retry.
                clearTimeout(autoTimer);
                autoTimer = setTimeout(eatAll, retryMs);
            }
            return;
        }
        eating = true;
        // In auto mode retries can repeat while a menu blocks consuming;
        // keep those in the log instead of spamming chat.
        if (autoEat) log(`Consuming ${stacks.length} card stack(s)...`);
        else message(`Consuming ${stacks.length} card stack(s)...`);
        stacks.forEach((item, i) => {
            const timer = setTimeout(() => {
                stackTimers.delete(timer);
                const prev = sentDbids.get(String(item.dbid));
                const tries = (prev ? prev.tries : 0) + 1;
                // The server rejects a consume larger than the collection
                // still needs (19/20 + stack of 5 fails entirely), so
                // after two failed full-stack attempts, retry amount 1.
                // Two failures first, so a briefly blocking menu doesn't
                // degrade a normal stack to one-by-one.
                const fails = prev ? (prev.fails || 0) + 1 : 0;
                const known = collectionCounts.get(item.id);
                const small = fails >= 2;
                sentDbids.set(String(item.dbid), { at: Date.now(), tries, fails, countBefore: known, id: item.id, amount: item.amount });
                const amount = known !== undefined
                    ? Math.min(item.amount, 20 - known)
                    : small ? 1 : item.amount;
                const packet = buildUsePacket(item.id, item.dbid, amount);
                delete packet.$fake; delete packet.$incoming;
                delete packet.$modified; delete packet.$silenced;
                mod.send('C_USE_ITEM', useVersion, packet);
                if (debug) log(`eat: sent C_USE_ITEM id=${item.id} amount=${amount}`);
                if (i === stacks.length - 1) {
                    eating = false;
                    if (autoEat) {
                        clearTimeout(autoTimer);
                        autoTimer = setTimeout(eatAll, retryMs);
                    }
                }
            }, i * 150);
            stackTimers.add(timer);
        });
    }

    // --- Raw packet discovery ----------------------------------------------
    // Goal: find the packet that carries card collection counts (the
    // 19/20 UI) so a future version can skip completed cards and eat
    // exactly the amount still needed. A full collection list is
    // likely large and/or full of known card ids, so those packets get
    // a complete chunked hex dump; routine traffic is one short line.
    const bakedIdSet = new Set(bakedCardIds);
    function cardIdsInPacket(data) {
        const found = new Set();
        if (!data || typeof data.readUInt32LE !== 'function') return found;
        for (let offset = 0; offset + 4 <= data.length; offset++) {
            const value = data.readUInt32LE(offset);
            if (bakedIdSet.has(value)) found.add(value);
        }
        return found;
    }

    function armRawLog(seconds) {
        disarmRawLog();
        // Pause auto-consume for the capture: eating mid-capture adds
        // noise and changes the very counts being captured. Restored
        // on disarm; the pause is never persisted (see persist()).
        rawPausedAutoEat = autoEat;
        autoEat = false;
        cancelEating();
        let packets = 0;
        const candidates = [];
        message(`Raw packet log armed for ${seconds}s. Auto-consume paused until it disarms. Open your card collection window and hover card stacks in your inventory now.`);
        rawHook = mod.hook('*', 'raw', (code, data, incoming, fake) => {
            if (fake || !data) return;
            packets++;
            const ids = cardIdsInPacket(data);
            const candidate = ids.size >= 3;
            // The hover tooltip response carries the collection count
            // for one card, so any packet naming a known card id gets
            // a full hex dump too.
            const cardPacket = ids.size >= 1;
            const largeServer = incoming && data.length >= 256;
            if (!candidate && !cardPacket && !largeServer) {
                log(`raw ${incoming ? 'S' : 'C'} opcode=${code} bytes=${data.length}`);
                return;
            }
            if (candidate) candidates.push(code);
            const idList = [...ids].slice(0, 22)
                .map((id) => bakedCardNames[String(id)] ? `${id} ${bakedCardNames[String(id)]}` : String(id))
                .join(', ');
            log(`raw ${incoming ? 'S' : 'C'} opcode=${code} bytes=${data.length}${candidate ? ` COLLECTION CANDIDATE cardIds=${ids.size} [${idList}${ids.size > 20 ? ', ...' : ''}]` : cardPacket ? ` CARD PACKET [${idList}]` : ' (large server packet)'}`);
            // Full hex, 1024 bytes per line: a 589-card collection
            // packet can exceed the old 8192-byte truncation, and the
            // tail is exactly what must not be lost.
            const parts = Math.ceil(data.length / 1024);
            for (let part = 0; part < parts; part++) {
                const chunk = data.subarray(part * 1024, (part + 1) * 1024);
                log(`raw-hex opcode=${code} part=${part + 1}/${parts} hex=${chunk.toString('hex')}`);
            }
        });
        rawTimer = setTimeout(() => {
            disarmRawLog();
            message(`Raw packet log disarmed: ${packets} packets, collection candidates: ${candidates.length ? [...new Set(candidates)].join(', ') : 'none'}. Paste the Toolbox log lines from the capture.`);
        }, seconds * 1000);
    }

    function disarmRawLog() {
        if (rawHook) { mod.unhook(rawHook); rawHook = null; }
        if (rawTimer) { clearTimeout(rawTimer); rawTimer = null; }
        if (rawPausedAutoEat !== null) {
            autoEat = rawPausedAutoEat;
            rawPausedAutoEat = null;
        }
        if (!config.debug) debug = false;
    }

    function updateAutoEat(on) {
        autoEat = on;
        if (!on) cancelEating();
        // A manual toggle during a capture wins over the restore value.
        if (rawPausedAutoEat !== null) rawPausedAutoEat = on;
    }

    function setAutoEat(on) {
        updateAutoEat(on);
        persist();
        message(`Auto-consume ${autoEat ? 'enabled: card stacks will be eaten as they appear' : 'disabled'}.`);
        if (autoEat) eatAll();
    }

    // --- Collection count updates ---------------------------------------------
    // Raw hook on the count-update opcode: uint16 len, uint16 opcode,
    // uint32 item id, uint32 new collection count, uint32 unknown.
    // Opcodes are per-patch, so this is best-effort: if the opcode
    // moves, counts simply stop updating and the amount-1 fallback
    // takes over again.
    try {
        mod.hook('*', 'raw', (code, data, incoming, fake) => {
            if (fake || !incoming || code !== 38933 || !data || data.length < 12) return;
            const id = data.readUInt32LE(4);
            const count = data.readUInt32LE(8);
            if (!cardIds.has(id) || count > 20) return;
            collectionCounts.set(id, count);
            confirmReports(id, count);
            log(`Collection count packet: ${cardLabel(id)} = ${count}/20`);
            persist();
        });
    } catch (err) {
        log('Collection count hook unavailable.', err && err.message);
    }

    // --- Full collection list at login -----------------------------------------
    // Raw hook on the collection-list opcode (20604, captured
    // 2026-12-14): uint16 len, uint16 opcode, uint16 entry count,
    // uint16 first-entry offset, then 12-byte entries chained by
    // offset: uint16 self, uint16 next, uint32 item id, uint32 count.
    // Cards absent from the list are at 0. Best-effort like the
    // count-update hook: if the opcode moves, learned counts and the
    // amount-1 fallback still apply.
    let collectionWindowUntil = 0; // accept full list only right after login
    try {
        mod.hook('*', 'raw', (code, data, incoming, fake) => {
            if (fake || !incoming || code !== 20604 || !data || data.length < 8) return;
            // Viewing another player's collection page sends the same
            // packet with THEIR counts (reported 2026-12-26: their
            // completed cards blocked eating his own). Only the list
            // the server sends at login is ours: accept within 30s
            // of S_LOGIN, once, ignore every later list.
            if (Date.now() > collectionWindowUntil) {
                log('Collection list ignored (outside login window; likely another player\'s page).');
                return;
            }
            collectionWindowUntil = 0;
            const entryCount = data.readUInt16LE(4);
            let pos = data.readUInt16LE(6);
            const seen = new Set();
            let guard = 0;
            while (pos + 12 <= data.length && guard++ < 2000) {
                const next = data.readUInt16LE(pos + 2);
                const id = data.readUInt32LE(pos + 4);
                const count = data.readUInt32LE(pos + 8);
                if (cardIds.has(id) && count <= 20) {
                    collectionCounts.set(id, count);
                    seen.add(id);
                }
                if (next <= pos) break;
                pos = next;
            }
            if (!seen.size) return;
            for (const id of bakedCardIds) {
                if (!seen.has(id)) collectionCounts.set(id, 0);
            }
            persist();
            const complete = [...seen].filter((id) => collectionCounts.get(id) >= 20).length;
            log(`Collection loaded: ${seen.size}/${entryCount} cards tracked, ${complete} complete.`);
            if (collectionExport) exportCollection();
            if (debug) message(`Collection loaded: ${seen.size} cards tracked, ${complete} complete.`);
        });
    } catch (err) {
        log('Collection list hook unavailable.', err && err.message);
    }

    // Full collection dump to the Toolbox log (not chat) whenever the
    // login list parses: grouped by card type, alphabetical within
    // each group, one line per card with all three rarities, plus
    // per-rarity totals.
    function exportCollection() {
        const categories = [
            [310000, 'Characters', 'Character'],
            [320000, 'Monsters', 'Monster'],
            [330000, 'Gatherables', 'Gatherable'],
            [340000, 'Fish', 'Fish'],
            [360000, 'Locations', 'Location'],
            [Infinity, 'Pets & Special', 'Pet & Special'],
        ];
        const byName = new Map(); // name -> {cat, plural, counts:{Common,Uncommon,Rare}}
        const totals = { Common: 0, Uncommon: 0, Rare: 0, Superior: 0 };
        const possible = { Common: 0, Uncommon: 0, Rare: 0, Superior: 0 };
        for (const id of bakedCardIds) {
            const name = bakedCardNames[String(id)] || `Card ${id}`;
            const [limit, plural, singular] = categories.find(([lim]) => id < lim);
            if (!byName.has(name)) byName.set(name, { plural, singular, counts: {} });
            const rarity = cardRarity(id);
            const count = collectionCounts.get(id) || 0;
            byName.get(name).counts[rarity] = count;
            totals[rarity] += count;
            possible[rarity] += 20;
        }
        log('--- Collection export ---');
        for (const [, plural] of categories) {
            const names = [...byName.entries()]
                .filter(([, v]) => v.plural === plural)
                .sort(([a], [b]) => a.localeCompare(b));
            if (!names.length) continue;
            log(`== ${plural} ==`);
            for (const [name, v] of names) {
                const parts = ['Common', 'Uncommon', 'Rare', 'Superior'].filter(r => byName.get(name).counts[r] !== undefined || r !== 'Superior')
                    .filter((r) => v.counts[r] !== undefined)
                    .map((r) => `${r} ${v.counts[r]}/20`);
                log(`${name} (${v.singular}) ${parts.join(', ')}`);
            }
        }
        log(`Totals: Common ${totals.Common}/${possible.Common}, `
            + `Uncommon ${totals.Uncommon}/${possible.Uncommon}, `
            + `Rare ${totals.Rare}/${possible.Rare}, `
            + `Superior ${totals.Superior}/${possible.Superior}`);
        log('--- End collection export ---');
    }

    // --- Login state message -------------------------------------------------
    // Tell the player which way auto-consume is set, once per login,
    // shortly after entering the world so the chat is ready.
    try {
        hookAnyVersion('S_LOGIN', 14, () => {
            pendingLoginReset = true;
            collectionWindowUntil = Date.now() + 30000;
            setTimeout(() => {
                if (!loginMessage) return;
                if (!enabled) message('Auto Card Consume is disabled (/8 autocard on to enable).');
                else if (autoEat) message('Auto Card Consume: auto-consume is ON (/8 eat off to stop).');
                else message('Auto Card Consume: auto-consume is OFF (/8 eat to start).');
                if (enabled) setTimeout(() => message('[Click Here] to adjust your autocard preferences (or use "/8 autocard ui")'), 300);
            }, 3000);
        });
    } catch (err) {
        log('S_LOGIN hook unavailable; no login state message.', err && err.message);
    }


    // --- Card box opener --------------------------------------------------
    // Box ids from the Ascendant item database (2026-12-16): Random
    // Boxes + category boxes 69000-69025, Partner boxes 208099/208100.
    // Opening flow adapted from generic-box-opener: replay C_USE_ITEM
    // with dbid 0, suppress the gacha window, fire C_GACHA_TRY on the
    // contract, and re-fire on loot/end events instead of timers.
    // 69005-69008 are trade tokens, not boxes (Brotato, 2026-12-16).
    const boxIds = new Set([
        69000, 69001, 69002, 69003, 69004,
        ...Array.from({ length: 17 }, (_, i) => 69009 + i),
        208099, 208100,
    ]);
    let boxPrompted = false;
    let lastBoxPromptAt = 0;
    let boxPromptTimer = null;
    let lastPromptedBoxTotal = 0; // once per batch, re-armed at zero boxes
    let openingBoxes = false;
    let gachaContract = 0;
    let lastContract = 0;
    let boxesOpened = 0;
    let currentBoxId = 0;
    let switchingBoxType = false;
    let expectedCancels = 0; // our own C_GACHA_CANCELs awaiting S_CANCEL_CONTRACT
    let exhaustedBoxIds = new Set(); // types the server cancelled on: gone even if the map still shows them
    let contractTries = 0; // C_GACHA_TRY sends on current contract without an end event
    let boxUseTries = 0; // C_USE_ITEM sends for a box type with no contract starting
    let typeBoxTotal = 0; // boxes of current type counted at run start
    let typeOpened = 0; // boxes of current type opened this run
    let boxSweepPasses = 0; // end-of-run inventory re-reads
    let pendingBoxUse = { id: 0, at: 0 }; // C_USE_ITEM sent, contract not started yet
    let boxTimer = null;

    function boxesInInventory() {
        // Bank round-trips mint a new dbid each time and the old
        // stack lingers as a ghost (log 2026-12-31: one box became
        // five x1 stacks). One stack per box type is the norm:
        // keep only the largest stack per type.
        const byType = new Map();
        for (const item of inventory.values()) {
            if (!boxIds.has(item.id)) continue;
            const prev = byType.get(item.id);
            if (!prev || item.amount > prev.amount) byType.set(item.id, item);
        }
        return [...byType.values()];
    }
    function logBoxState(where) {
        // dbids are BigInt: JSON.stringify(boxes) throws and kills the
        // caller (v1.7.5 diagnostic bug). Log id x amount only.
        const boxes = boxesInInventory().map((b) => `${b.id}x${b.amount}`).join(',');
        log(`${where} boxes=[${boxes}] current=${currentBoxId} contract=${gachaContract} exhausted=[${[...exhaustedBoxIds].join(',')}]`);
    }
    function checkBoxes() {
        const boxes = boxesInInventory().filter((b) => !exhaustedBoxIds.has(b.id));
        if (boxes.length || openingBoxes) logBoxState('checkBoxes');
        const total = boxes.reduce((n, b) => n + b.amount, 0);
        if (!boxes.length) { boxPrompted = false; lastPromptedBoxTotal = 0; return; }
        if (!enabled || !askOpenBoxes || openingBoxes) return;
        // Re-prompt when a NEW set arrives (total grew since last
        // prompt) so an ignored prompt scrolling away is not lost,
        // but debounce 30s so picking up several stacks in a row
        // prompts once, not per stack (requested 2026-12-30).
        const newSet = total > lastPromptedBoxTotal;
        if (boxPrompted && !newSet) return;
        if (Date.now() - lastBoxPromptAt < 30000) {
            // Schedule the re-prompt instead of dropping it: a box
            // arriving inside the debounce window otherwise never
            // updates the prompt count (reported 2026-12-31).
            if (!boxPromptTimer) {
                boxPromptTimer = setTimeout(() => { boxPromptTimer = null; checkBoxes(); },
                    30000 - (Date.now() - lastBoxPromptAt));
            }
            return;
        }
        boxPrompted = true;
        lastBoxPromptAt = Date.now();
        lastPromptedBoxTotal = total;
        message(`Card Boxes detected in inventory (${total}) [Open All]`);
    }
    function openAllBoxes() {
        if (!enabled || openingBoxes) return;
        if (!canUseItem()) {
            message('No location yet this session: move a step, then click [Open All] again.');
            boxPrompted = false;
            return;
        }
        if (!boxesInInventory().length) { message('No card boxes in inventory.'); return; }
        openingBoxes = true;
        boxesOpened = 0;
        contractTries = 0; // fresh run: never inherit a prior run's failed tries
        emptyBoxChecks = 0;
        exhaustedBoxIds = new Set();
        typeBoxTotal = 0;
        typeOpened = 0;
        boxSweepPasses = 0;
        // Stale expectedCancels from a prior run's finish-cancel
        // (server may never echo it) made us ignore the server's
        // type-exhausted cancels, stalling ~17s per type on the
        // try cap (log 2026-12-23, 12 boxes).
        expectedCancels = 0;
        message('Opening all card boxes...');
        openNextBox();
    }
    function stopBoxes(reason) {
        if (!openingBoxes) return;
        openingBoxes = false;
        // Close the gacha contract properly; leaving it open menu-
        // blocks item use until the player acts (Brotato, 2026-12-17).
        // Always cancel the last contract on finish, even if the
        // server already cancelled it: a suppressed gacha window can
        // leave the client menu-blocked, silently failing consumes
        // (log 2026-12-18).
        // Only cancel a contract the server still holds. Cancelling
        // an already-cancelled contract draws "You can't do that
        // now." (log 2026-12-30); the menu-block case this guarded
        // against is covered by the type-switch cancels.
        if (gachaContract) {
            expectedCancels++;
            try { mod.toServer('C_GACHA_CANCEL', 1, { id: gachaContract }); } catch (e) { /* */ }
        }
        gachaContract = 0;
        lastContract = 0;
        contractTries = 0;
        clearTimeout(boxTimer);
        for (const [key, item] of [...inventory.entries()]) {
            if (exhaustedBoxIds.has(item.id)) inventory.delete(key);
        }
        boxPrompted = false;
        // Fully re-arm the prompt: a new box landing right after a
        // run must prompt immediately, not wait out the debounce or
        // hide behind the exhausted set (reported 2026-12-31).
        exhaustedBoxIds = new Set();
        lastPromptedBoxTotal = 0;
        lastBoxPromptAt = 0;
        message(`Box opener stopped (${reason}). Opened ${boxesOpened} box(es).`);
        checkBoxes();
        // Jump straight into eating the fragments that just landed.
        // Clear in-flight marks from any consume sent during opening.
        for (const sent of sentDbids.values()) sent.at = 0;
        if (enabled && autoEat && canUseItem()) {
            clearTimeout(autoTimer);
            // Let the final contract cancel settle first; eating
            // 100ms after stop raced it and drew "You can't do
            // that now." (log 2026-12-30).
            autoTimer = setTimeout(eatAll, 100);
        }
    }
    let emptyBoxChecks = 0;
    function openNextBox() {
        if (!openingBoxes) return;
        clearTimeout(boxTimer);
        // A type the server cancelled on is exhausted even if the map
        // still shows its stack at a stale amount (reported
        // 2026-12-18: kept retrying the first stack, ignoring the
        // next set). Only non-exhausted stacks count as remaining.
        const boxes = boxesInInventory().filter((b) => !exhaustedBoxIds.has(b.id));
        logBoxState('openNextBox');
        if (!boxes.length) {
            // Inventory map can transiently lose stacks during loot
            // updates (reported 2026-12-18: stopped after 1 of 5).
            // Recheck a few times before believing it.
            if (++emptyBoxChecks <= 2) { boxTimer = setTimeout(openNextBox, 150); return; }
            emptyBoxChecks = 0;
            stopBoxes('no boxes left');
            return;
        }
        emptyBoxChecks = 0;
        // A gacha contract is tied to one box type; when that type
        // runs out, cancel it and start the next type so one click
        // opens every type.
        if (gachaContract && !boxes.some((b) => b.id === currentBoxId)) {
            if (currentBoxId) exhaustedBoxIds.add(currentBoxId);
            // Our own cancel: ignore the S_CANCEL_CONTRACT it triggers
            // (it stopped the sequence, verified 2026-12-16) and
            // suppress the empty gacha window that follows.
            expectedCancels++;
            try { mod.toServer('C_GACHA_CANCEL', 1, { id: gachaContract }); } catch (e) { /* */ }
            gachaContract = 0;
        }
        const mapTypeAmount = boxes.filter((b) => b.id === currentBoxId).reduce((n, b) => n + b.amount, 0);
        if (gachaContract && mapTypeAmount + typeOpened > typeBoxTotal && mapTypeAmount > 1) {
            // High-ping loot lag: map amount arrived late and shows
            // more than counted at type start. Extend, don't stop
            // early and leave boxes unopened (reported 2026-12-30,
            // 35 boxes, 7 left).
            typeBoxTotal = mapTypeAmount + typeOpened;
        }
        if (gachaContract && typeBoxTotal > 0 && typeOpened >= typeBoxTotal) {
            // We opened exactly the counted amount; map may still
            // show a ghost x1 (stack deletion never reflected).
            // Don't send another try into SMT_USE_ITEM_NO_EXIST.
            exhaustedBoxIds.add(currentBoxId);
            expectedCancels++;
            try { mod.toServer('C_GACHA_CANCEL', 1, { id: gachaContract }); } catch (e) { /* */ }
            gachaContract = 0;
            currentBoxId = 0;
            typeBoxTotal = 0;
            typeOpened = 0;
            boxTimer = setTimeout(openNextBox, 150);
            return;
        }
        if (gachaContract) {
            // Ghost stacks: map shows boxes the server says are gone,
            // tries fail silently (@401) with no cancel/end. Cap tries
            // per contract, then mark the type exhausted and move on.
            const typeAmount = boxes.filter((b) => b.id === currentBoxId).reduce((n, b) => n + b.amount, 0);
            if (++contractTries > typeAmount + 2) {
                contractTries = 0;
                if (currentBoxId) exhaustedBoxIds.add(currentBoxId);
                expectedCancels++;
                try { mod.toServer('C_GACHA_CANCEL', 1, { id: gachaContract }); } catch (e) { /* */ }
                gachaContract = 0;
                boxTimer = setTimeout(openNextBox, 150);
                return;
            }
            try { mod.toServer('C_GACHA_TRY', 2, { id: gachaContract, amount: 1 }); }
            catch (e) { try { mod.toServer('C_GACHA_TRY', 1, { id: gachaContract }); } catch (e2) { /* */ } }
        } else {
            // A cancel can beat the queued GACHA_END recheck, landing
            // us here twice for the same next type. Don't send a
            // second C_USE_ITEM while the first contract is pending.
            if (pendingBoxUse.id === boxes[0].id && Date.now() - pendingBoxUse.at < 2000) {
                boxTimer = setTimeout(openNextBox, 150);
                return;
            }
            // No contract ever starts (log 2026-12-19, alt character):
            // cap use sends per type, then mark exhausted and move on.
            if (++boxUseTries > 3) {
                boxUseTries = 0;
                exhaustedBoxIds.add(boxes[0].id);
                boxTimer = setTimeout(openNextBox, 150);
                return;
            }
            currentBoxId = boxes[0].id;
            typeBoxTotal = boxes.filter((b) => b.id === currentBoxId).reduce((n, b) => n + b.amount, 0);
            typeOpened = 0;
            pendingBoxUse = { id: boxes[0].id, at: Date.now() };
            const event = buildUsePacket(boxes[0].id, 0n, 1);
            mod.toServer('C_USE_ITEM', useVersion, event);
        }
        // Safety net: if no loot/end event arrives, retry, then give up.
        boxTimer = setTimeout(() => {
            if (boxesInInventory().length) openNextBox();
            else stopBoxes('no boxes left');
        }, 5500);
    }
    try {
        mod.hook('S_REQUEST_CONTRACT', '*', (event) => {
            if (!openingBoxes || event.type !== 53) return;
            mod.hookOnce('S_GACHA_START', 'raw', () => {
                pendingBoxUse = { id: 0, at: 0 };
                boxUseTries = 0;
                contractTries = 0; // cap is per contract, not per run
                gachaContract = event.id;
                lastContract = event.id;
                openNextBox();
                return false; // suppress the roulette window
            });
            return false;
        });
        mod.hook('S_GACHA_END', 'raw', () => {
            if (openingBoxes && gachaContract) { boxesOpened++; typeOpened++; contractTries = 0; process.nextTick(openNextBox); }
        });
        mod.hook('S_CANCEL_CONTRACT', '*', (event) => {
            if (event.type !== 53) return;
            log(`S_CANCEL_CONTRACT type=${event.type} expectedCancels=${expectedCancels} opening=${openingBoxes}`);
            if (expectedCancels > 0) { expectedCancels--; return false; } // our own cancel, hide window
            if (!openingBoxes) return;
            gachaContract = 0;
            // Server cancels when the contract's box type runs out
            // before our map notices (log 2026-12-18: expectedCancels=0).
            // If boxes remain, start the next type instead of stopping.
            // Map may not show remaining boxes yet at cancel time
            // (log 2026-12-18: cancel 126ms after loot). Recheck.
            if (currentBoxId) exhaustedBoxIds.add(currentBoxId);
            currentBoxId = 0;
            contractTries = 0; // next type starts with a clean cap
            clearTimeout(boxTimer);
            boxTimer = setTimeout(openNextBox, 150);
        });
        mod.hook('S_SYSTEM_MESSAGE_LOOT_ITEM', 'raw', () => {
            if (openingBoxes && !gachaContract) { boxesOpened++; openNextBox(); }
        });
        mod.hook('S_SYSTEM_MESSAGE', '*', (event) => {
            if (!openingBoxes) return;
            let id = '';
            try { id = mod.parseSystemMessage(event.message).id; } catch (e) { /* */ }
            log(`S_SYSTEM_MESSAGE id=${id} while opening boxes`);
            // "Out of that item": our map held a ghost stack. Mark the
            // type exhausted and move to the next type instead of
            // stopping the whole run or retrying into the message
            // repeatedly (reported 2026-12-30).
            if (['SMT_GACHA_NO_MORE_ITEM_SHORT', 'SMT_COMMON_NO_MORE_ITEM_TO_USE',
                 'SMT_NOTI_LEFT_LIMITED_GACHA_ITEM', 'SMT_USE_ITEM_NO_EXIST'].includes(id)) {
                if (currentBoxId) exhaustedBoxIds.add(currentBoxId);
                for (const [key, item] of [...inventory.entries()]) {
                    if (item.id === currentBoxId) inventory.delete(key);
                }
                if (gachaContract) {
                    expectedCancels++;
                    try { mod.toServer('C_GACHA_CANCEL', 1, { id: gachaContract }); } catch (e) { /* */ }
                    gachaContract = 0;
                }
                currentBoxId = 0;
                contractTries = 0;
                boxUseTries = 0;
                clearTimeout(boxTimer);
                boxTimer = setTimeout(openNextBox, 150);
                return;
            }
            if (['SMT_ITEM_MIX_NEED_METERIAL', 'SMT_CANT_CONVERT_NOW',
                 'SMT_GACHA_CANCEL',
                 'SMT_INVEN_FULL', 'SMT_INVENTORY_FULL', 'SMT_CANT_PICK_UP_ITEM']
                .includes(id)) stopBoxes(id);
        });
    } catch (err) {
        log('Box opener hooks unavailable:', err && err.message);
    }

    // Settings registry shared by the chat panel and GUI window.
    const settingDefs = [
        ['enabled', 'Mod enabled', () => enabled, setEnabled],
        ['autoEat', 'Auto-consume card stacks', () => autoEat, updateAutoEat],
        ['confirmRare', 'Ask before consuming rare stacks', () => confirmRare, (v) => { confirmRare = v; }],
        ['collectionExport', 'Export collection to log at login', () => collectionExport, (v) => { collectionExport = v; }],
        ['leftoverReporting', 'Report leftover stacks', () => leftoverReporting, (v) => { leftoverReporting = v; }],
        ['quietMode', 'Quiet mode (only clickable links + command replies)', () => quietMode, (v) => { quietMode = v; }],
        ['loginMessage', 'Show state at login', () => loginMessage, (v) => { loginMessage = v; }],
        ['chatColors', 'Color rarity words in chat', () => chatColors, (v) => { chatColors = v; }],
        ['debugLogging', 'Debug logging', () => debug, (v) => { debug = v; }],
        ['askOpenBoxes', 'Ask to open all card boxes', () => askOpenBoxes, (v) => { askOpenBoxes = v; }],
        ['toolboxLog', 'Log to Toolbox log', () => toolboxLog, (v) => { toolboxLog = v; }],
    ];
    // Panel buttons link real fragment ids: the client silently
    // drops chat lines linking unknown item ids (verified in game
    // 2026-12-14; fake ids 54270003+ never arrived, while the rare
    // Yes/No ids happen to render). Clicks are intercepted below
    // before any tooltip request reaches the server.
    function printSettingsPanel() {
        // Stagger lines slightly so they arrive in order. The real
        // culprit for vanishing panel lines was font color inside
        // the links (see message()); 100ms pacing is plenty.
        const lines = ['Auto Card Consume settings:'];
        settingDefs.forEach(([, label, get], i) => {
            lines.push(`${label}: ${get() ? 'ON' : 'OFF'} [Enable:${i}] [Disable:${i}]`);
        });
        lines.forEach((line, i) => setTimeout(() => message(line), i * 100));
    }
    function setSetting(index, value) {
        const def = settingDefs[index];
        if (!def) return;
        def[3](value);
        persist();
        message(`${def[1]}: ${value ? 'ON' : 'OFF'}`);
    }

    // Intercept clicks on the fake Yes/No item links.
    try {
        mod.hook('C_REQUEST_NONDB_ITEM_INFO', '*', { order: -100010, filter: { fake: null, silenced: false, modified: null } }, (event) => {
            if (event.item === 54270001) { answerRare('yes'); return false; }
            if (event.item === 54270002) { answerRare('no'); return false; }
            if (event.item === clickHereId) { openGui('settings'); return false; }
            if (event.item === 54270004) { openAllBoxes(); return false; }
            const panelIndex = panelButtonIds.indexOf(event.item);
            if (panelIndex >= 0 && panelIndex < settingDefs.length * 2) {
                setSetting(Math.floor(panelIndex / 2), panelIndex % 2 === 0);
                return false;
            }
        });
    } catch (err) {
        log('Rare prompt link hook unavailable; typed /8 rare yes|no still works.', err && err.message);
    }

    function answerRare(answer, key) {
        if (!key) key = rarePending.shift();
        else rarePending.splice(rarePending.indexOf(key), 1);
        if (!key) {
            message('No rare card stack is waiting for an answer.');
            return;
        }
        const item = inventory.get(key);
        rarePrompted.delete(key);
        if (answer === 'yes' && item) {
            rareApproved.add(key);
            message(inCombat()
                ? `Rare stack approved: ${item.amount}x ${cardLabel(item.id)} — will consume when out of combat.`
                : `Consuming rare stack: ${item.amount}x ${cardLabel(item.id)}`);
            eatAll(true, key);
        } else if (answer === 'no') {
            rareDeclined.add(key);
            message(item
                ? `Keeping rare stack: ${item.amount}x ${cardLabel(item.id)} (won't ask again this session).`
                : 'Keeping that rare stack (won\'t ask again this session).');
        }
    }

    // --- Custom UI window (Toolbox GUI mode only) -----------------------------
    // tera-mod-ui Host with our own HTML: Settings / Session Stats /
    // About tabs, alwaysOnTop so it opens in front of the game like
    // NGSP's panel. Guarded so console-mode installs still load.
    // The Toolbox updater does not reliably refresh/add UI files,
    // so the page ships inside index.js and is written out on load.
    const UI_HTML = "<!DOCTYPE html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n<title>Auto Card Consume</title>\n<style>\n  body { background:#1e2126; color:#e8e8e8; font-family:Segoe UI, sans-serif; margin:0; }\n  header { background:#2c2f33; padding:10px 14px; font-size:17px; font-weight:600; }\n  nav { display:flex; background:#23262b; }\n  nav button { flex:1; background:none; border:none; color:#b9bbbe; padding:10px; font-size:14px; cursor:pointer; border-bottom:3px solid transparent; }\n  nav button.active { color:#fff; border-bottom-color:#7cfc00; }\n  section { display:none; padding:14px; }\n  section.active { display:block; }\n  .row { display:flex; justify-content:space-between; align-items:center; padding:8px 0; border-bottom:1px solid #33373d; }\n  .toggle { background:#4f545c; color:#fff; border:none; border-radius:12px; padding:4px 14px; cursor:pointer; min-width:64px; }\n  .toggle.on { background:#43b581; }\n  h3 { color:#fff; font-weight:bold; margin:0; font-size:15px; }\n  .cat { border:1px solid #33373d; border-radius:8px; margin:14px 0; overflow:hidden; }\n  .cat h3 { background:#2c2f33; padding:8px 12px; border-bottom:1px solid #33373d; }\n  .cat .stat { padding:7px 12px; }\n  .cat .stat + .stat { border-top:1px solid #26292e; }\n  #ver { font-size:12px; color:#8e9297; font-weight:normal; }\n  .stat { display:flex; justify-content:space-between; padding:3px 0; }\n  .rare { color:#4da6ff; } .superior { color:#ffa500; } .uncommon { color:#7cfc00; }\n  code { background:#2c2f33; padding:1px 6px; border-radius:4px; }\n  .cmd { padding:6px 0; border-bottom:1px solid #33373d; }\n  .empty { color:#8e9297; }\n</style>\n</head>\n<body>\n<header>Auto Card Consume <span id=\"ver\">v1.7.39</span></header>\n<nav>\n  <button data-tab=\"settings\" class=\"active\">Settings</button>\n  <button data-tab=\"stats\">Session Stats</button>\n  <button data-tab=\"about\">About</button>\n</nav>\n<section id=\"settings\" class=\"active\"></section>\n<section id=\"stats\"></section>\n<section id=\"about\">\n  <div class=\"cmd\"><code>/8 eat</code> / <code>/8 eat off</code> \u2014 auto-consume card stacks as they appear (on by default)</div>\n  <div class=\"cmd\"><code>/8 eatcards</code> \u2014 consume every card stack in inventory now</div>\n  <div class=\"cmd\"><code>/8 cardbox</code> \u2014 open all card boxes in inventory</div>\n  <div class=\"cmd\"><code>/8 autocard settings</code> \u2014 settings panel in proxy chat with clickable buttons</div>\n  <div class=\"cmd\"><code>/8 autocard ui</code> \u2014 open this window</div>\n  <div class=\"cmd\"><code>/8 rare yes</code> / <code>/8 rare no</code> \u2014 answer a rare-stack prompt by typing</div>\n  <div class=\"cmd\"><code>/8 autocard</code> \u2014 status</div>\n  <div class=\"cmd\"><code>/8 autocard on</code> / <code>off</code> \u2014 enable/disable the mod</div>\n  <div class=\"cmd\"><code>/8 autocard auto on|off</code> \u2014 alias of <code>/8 eat</code></div>\n  <div class=\"cmd\"><code>/8 autocard eat</code> \u2014 alias of <code>/8 eatcards</code></div>\n  <div class=\"cmd\"><code>/8 autocard learn</code> \u2014 record the next used item's id as a card</div>\n  <div class=\"cmd\"><code>/8 autocard cards</code> \u2014 list known card item ids</div>\n  <div class=\"cmd\"><code>/8 autocard forget &lt;id&gt;</code> \u2014 remove a learned card id</div>\n  <div class=\"cmd\"><code>/8 autocard debug [seconds]</code> \u2014 raw packet capture</div>\n  <div class=\"cmd\"><code>/8 autocard debuglogin</code> \u2014 capture packets at next login</div>\n</section>\n<script>\n  document.querySelectorAll('nav button').forEach(b => b.onclick = () => {\n    document.querySelectorAll('nav button, section').forEach(el => el.classList.remove('active'));\n    b.classList.add('active');\n    document.getElementById(b.dataset.tab).classList.add('active');\n  });\n  // The mod pushes state by calling __renderState directly and\n  // polls __pending for toggle clicks: tera-mod-ui's IPC handshake\n  // does not reach the mod on Ascendant's Toolbox build.\n  window.__pending = [];\n  window.__renderState = (state) => {\n    if (state.version) document.getElementById('ver').textContent = 'v' + state.version;\n    const s = document.getElementById('settings');\n    s.innerHTML = '';\n    state.settings.forEach((def, i) => {\n      const row = document.createElement('div'); row.className = 'row';\n      const label = document.createElement('span'); label.textContent = def.label;\n      const btn = document.createElement('button');\n      btn.className = 'toggle' + (def.value ? ' on' : '');\n      btn.textContent = def.value ? 'ON' : 'OFF';\n      btn.onclick = () => window.__pending.push([i, !def.value]);\n      row.append(label, btn); s.append(row);\n    });\n    const st = document.getElementById('stats');\n    st.innerHTML = '';\n    if (!state.stats.length) { st.innerHTML = '<p class=\"empty\">No cards consumed yet this session.</p>'; return; }\n    let lastCat = '', box = null;\n    state.stats.forEach(entry => {\n      if (entry.category !== lastCat) {\n        lastCat = entry.category;\n        box = document.createElement('div'); box.className = 'cat';\n        const h = document.createElement('h3'); h.textContent = lastCat;\n        box.append(h); st.append(box);\n      }\n      const row = document.createElement('div'); row.className = 'stat';\n      const name = document.createElement('span');\n      name.textContent = entry.name + ' (' + entry.rarity + ')';\n      if (entry.rarity !== 'Common') name.className = entry.rarity.toLowerCase();\n      const amt = document.createElement('span'); amt.textContent = entry.amount + 'x';\n      row.append(name, amt); box.append(row);\n    });\n  };\n</script>\n</body>\n</html>\n";
    try { require('fs').writeFileSync(require('path').join(mod.info.path, 'ui.html'), UI_HTML); } catch (e) { /* read-only install */ }
    let ui = null;
    function uiState() {
        const categories = [
            [310000, 'Characters'], [320000, 'Monsters'],
            [330000, 'Gatherables'], [340000, 'Fish'],
            [360000, 'Locations'], [Infinity, 'Pets & Special'],
        ];
        const stats = [...sessionStats.entries()]
            .map(([id, amount]) => ({
                category: categories.find(([lim]) => id < lim)[1],
                name: bakedCardNames[String(id)] || `Card ${id}`,
                rarity: cardRarity(id),
                amount,
            }))
            .sort((a, b) => a.category.localeCompare(b.category)
                || a.name.localeCompare(b.name));
        return {
            settings: settingDefs.map(([, label, get]) => ({ label, value: !!get() })),
            stats,
        };
    }
    function pushUiState() {
        if (!ui || !ui.window) return;
        try {
            ui.window.webContents.executeJavaScript(
                `window.__renderState && window.__renderState(${JSON.stringify(uiState())})`);
        } catch (e) { /* window closed */ }
    }
    // Poll the page for toggle clicks (see ui/index.html).
    const uiTimer = setInterval(() => {
        if (!ui || !ui.window) return;
        try {
            ui.window.webContents.executeJavaScript(
                'window.__pending ? window.__pending.splice(0) : []')
                .then((pending) => {
                    if (!pending || !pending.length) return;
                    pending.forEach(([index, value]) => setSetting(index, !!value));
                    pushUiState();
                }).catch(() => {});
        } catch (e) { /* window closed */ }
    }, 500);
    try {
        if (global.TeraProxy && global.TeraProxy.GUIMode) {
            const { Host } = require('tera-mod-ui');
            ui = new Host(mod, 'ui.html', {
                alwaysOnTop: true,
                width: 460,
                height: 560,
                title: 'Auto Card Consume',
                autoHideMenuBar: true,
            }, false);
        }
    } catch (err) {
        log('Custom UI unavailable.', err && err.message);
        ui = null;
    }

    function openUi() {
                if (ui) {
                    ui.show();
                    // Electron can serve a cached copy of the page
                    // after an update; force a fresh load.
                    // Load the embedded page directly; no file
                    // on disk involved at all.
                    try { ui.window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(UI_HTML)); } catch (e) { /* keep file page */ }
                    // Host.show() alone leaves the window behind
                    // the game (verified 2026-12-16, borderless);
                    // force it forward like NGSP's panel.
                    try {
                        const win = ui.window;
                        if (win) {
                            const raise = () => {
                                try {
                                    if (win.isDestroyed && win.isDestroyed()) return;
                                    win.setAlwaysOnTop(true, 'screen-saver');
                                    win.moveTop();
                                    win.focus();
                                } catch (e) { /* window closed before retry */ }
                            };
                            raise();
                            win.once('ready-to-show', raise);
                            // Windows focus-stealing prevention can
                            // ignore the first raise; retry briefly.
                            [300, 800, 1500].forEach((ms) => setTimeout(raise, ms));
                        }
                    } catch (e) { /* window internals differ */ }
                    pushUiState();
                    // Page may not be listening yet on first open;
                    // resend shortly after.
                    setTimeout(pushUiState, 1000);
                    setTimeout(pushUiState, 2500);
                }
                else message('Settings UI needs Toolbox GUI mode. Commands still work: /8 eat [off], /8 autocard settings.');

    }

    // --- In-game GUI (announcement window, technique from fps-utils) ---
    // S_ANNOUNCE_UPDATE_NOTIFICATION renders HTML natively in game;
    // admincommand: links are dead in chat but clickable here, and
    // the C_ADMIN hook turns them back into commands.
    mod.hook('C_ADMIN', 1, { order: 100010, filter: { fake: null, silenced: false, modified: null } }, (event) => {
        if (!event.command || !event.command.includes('autocard gui')) return;
        for (const cmd of event.command.split(';')) {
            const c = cmd.trim().replace(/^\//, '');
            if (c.startsWith('autocard gui')) {
                const parts = c.split(/\s+/);
                guiCommand(parts[2], parts[3]);
            }
        }
        return false;
    });
    function guiLink(cmd, text, color) {
        return `<a href="admincommand:/@autocard gui ${cmd};">` +
            `<font color="${color}" size="+18">${text}</font></a>`;
    }
    function openGui(page) {
        const nav = guiLink('settings', '[Settings]', '#FFD700') + '&nbsp;&nbsp;' +
            guiLink('stats', '[Session Stats]', '#FFD700') + '&nbsp;&nbsp;' +
            guiLink('about', '[About]', '#FFD700') + '<br><br>';
        let body = nav;
        if (page === 'stats') {
            const stats = uiState().stats;
            if (!stats.length) body += '<font size="+18">No cards consumed yet this session.</font>';
            let lastCat = '';
            for (const e of stats) {
                if (e.category !== lastCat) { lastCat = e.category; body += `<br><font color="#FFFFFF" size="+20"><b>${lastCat}</b></font><br>`; }
                const color = e.rarity === 'Superior' ? '#FFA500' : e.rarity === 'Rare' ? '#4DA6FF' : e.rarity === 'Uncommon' ? '#7CFC00' : '#E8E8E8';
                body += `<font color="${color}" size="+18">${e.name} (${e.rarity})</font><font size="+18"> - ${e.amount}x</font><br>`;
            }
        } else if (page === 'about') {
            const cmd = (c, d) => `<font color="#FFD700" size="+18">${c}</font><font size="+18"> - ${d}</font><br>`;
            body += cmd('/8 eat', 'auto-consume card stacks as they appear') +
                cmd('/8 eat off', 'stop auto-consuming') +
                cmd('/8 eatcards', 'consume every card stack now') +
                cmd('/8 cardbox', 'open all card boxes in inventory') +
                cmd('/8 autocard ui', 'this window') +
                cmd('/8 autocard settings', 'chat settings panel') +
                cmd('/8 rare yes', 'answer a rare-stack prompt yes') +
                cmd('/8 rare no', 'answer a rare-stack prompt no') +
                cmd('/8 autocard', 'status');
        } else {
            settingDefs.forEach(([, label, get], i) => {
                const on = !!get();
                body += `<font color="${on ? '#7CFC00' : '#FF6B6B'}" size="+18">${on ? 'ON ' : 'OFF'}</font>` +
                    `<font size="+18"> ${label} </font>` +
                    (on ? guiLink('toggle ' + i, '[Disable]', '#FF6B6B')
                        : guiLink('toggle ' + i, '[Enable]', '#7CFC00')) + '<br>';
            });
        }
        try {
            mod.toClient('S_ANNOUNCE_UPDATE_NOTIFICATION', 1, {
                id: 0, title: 'Auto Card Consume', body,
            });
        } catch (e) { log('GUI open failed:', e && e.message); }
    }
    function guiCommand(page, arg) {
        if (page === 'toggle') {
            const def = settingDefs[Number(arg)];
            if (def) { def[3](!def[2]()); persist(); }
            openGui('settings');
        } else openGui(page || 'settings');
    }


    // --- Commands ------------------------------------------------------------
    if (mod.command) {
        // Short aliases: /8 eatcards == /8 autocard eat
        //                /8 eat [off] == /8 autocard auto on|off
        const typed = (fn) => (...a) => { commandReplyUntil = Date.now() + 3000; return fn(...a); };
        mod.command.add('eatcards', typed(() => eatAll(true)));
        mod.command.add('eat', typed((arg) => setAutoEat(String(arg || 'on').toLowerCase() !== 'off')));
        mod.command.add('autoeatcards', typed((arg) => setAutoEat(String(arg || 'on').toLowerCase() !== 'off')));
        mod.command.add('rare', typed((arg) => answerRare(String(arg || '').toLowerCase())));
        mod.command.add('cardbox', typed(() => openAllBoxes()));
    
    mod.command.add('autocard', typed((arg, arg2, arg3) => {
            switch ((arg || '').toLowerCase()) {
                case 'on':
                    setEnabled(true);
                    persist();
                    message('Auto Card Consume enabled.');
                    break;
                case 'off':
                    setEnabled(false);
                    persist();
                    message('Auto Card Consume disabled.');
                    break;
                case 'forget': {
                    // /8 autocard forget <id>  |  /8 autocard forget all
                    const target = String(arg2 || '').toLowerCase();
                    if (target === 'all') {
                        cardIds.clear();
                        for (const id of bakedCardIds) cardIds.add(id);
                        persist();
                        message('Forgot all learned card item ids. Baked-in fragment ids remain.');
                    } else if (cardIds.delete(Number(target))) {
                        persist();
                        message(`Forgot card item id ${target}.`);
                    } else {
                        message(`Card item id ${target || '(missing)'} was not in the known list.`);
                    }
                    break;
                }
                case 'eat':
                    eatAll(true);
                    break;
                case 'settings':
                    printSettingsPanel();
                    break;
                case 'ui':
                    openGui('settings');
                    break;
                case 'oldui':
                    openUi();
                    break;
                case 'gui':
                    guiCommand(String(arg2 || 'settings').toLowerCase(), arg3);
                    break;
                case 'rare':
                    answerRare(String(arg2 || '').toLowerCase(), arg3 ? String(arg3) : undefined);
                    break;
                case 'auto':
                    setAutoEat(String(arg2 || '').toLowerCase() === 'on');
                    break;
                case 'debug':
                    debug = true;
                    armRawLog(Math.min(300, Math.max(5, parseInt(arg2, 10) || 30)));
                    break;
                case 'debuglogin':
                    if (settings) { settings.debugOnLoad = true; persist(); }
                    message('Debug capture will arm automatically next time the module loads (restart Toolbox / relog). It runs 60s from load.');
                    break;
                case 'learn':
                    learnNext = true;
                    message('Learn mode: use (consume) one card manually and its item id will be recorded.');
                    break;
                case 'cards': {
                    const baked = new Set(bakedCardIds);
                    const learned = [...cardIds].filter((id) => !baked.has(id));
                    message(`Known card item ids: ${bakedCardIds.length} baked-in fragments + ${learned.length} learned${learned.length ? ` (${learned.join(', ')})` : ''}.`);
                    break;
                }
                default:
                    message(`Auto Card Consume is ${enabled ? 'enabled' : 'disabled'}. Commands: eat, auto on|off, on, off, settings, ui, rare yes|no, debug, learn, cards, forget <id|all>.`);
            }
        }));
    }

    if (settings && settings.debugOnLoad) {
        settings.debugOnLoad = false;
        debug = true;
        persist();
        armRawLog(60);
    }

    this.destructor = () => {
        enabled = false;
        cancelEating();
        openingBoxes = false;
        clearTimeout(boxTimer);
        clearInterval(uiTimer);
        disarmRawLog();
        if (ui) { try { ui.close(); } catch (err) { /* already closed */ } ui = null; }
    };
};
