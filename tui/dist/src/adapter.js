import { RGBA, StyledText, TextRenderable } from "@opentui/core";
import { isEnabled } from "./config.js";
import { formatClock } from "./timestamps.js";
const SEPARATOR = " · ";
const USER_PREFIX = "\n";
const STAMP_KEY = Symbol.for("message-timestamps.stamps");
function createStampStore() {
    return {
        stamped: new Set(),
        texts: new Map(),
        signature: null,
        enabled: true,
        inserted: [],
        userStamped: new WeakSet(),
        footerStamped: new WeakSet(),
        userWidth: 0,
    };
}
function ownDataValue(target, key) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    return descriptor !== undefined && "value" in descriptor
        ? { ok: true, value: descriptor.value }
        : { ok: false, value: undefined };
}
// Only a plain own-property store with genuine data fields is safe to share.
function isWellFormedStore(value) {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const stamped = ownDataValue(value, "stamped");
    const texts = ownDataValue(value, "texts");
    const signature = ownDataValue(value, "signature");
    const enabled = ownDataValue(value, "enabled");
    const inserted = ownDataValue(value, "inserted");
    const userStamped = ownDataValue(value, "userStamped");
    const footerStamped = ownDataValue(value, "footerStamped");
    return (stamped.ok &&
        stamped.value instanceof Set &&
        texts.ok &&
        texts.value instanceof Map &&
        signature.ok &&
        (typeof signature.value === "string" || signature.value === null) &&
        enabled.ok &&
        typeof enabled.value === "boolean" &&
        inserted.ok &&
        Array.isArray(inserted.value) &&
        userStamped.ok &&
        userStamped.value instanceof WeakSet &&
        footerStamped.ok &&
        footerStamped.value instanceof WeakSet);
}
function getStampStore() {
    try {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, STAMP_KEY);
        const candidate = descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
        if (isWellFormedStore(candidate)) {
            return candidate;
        }
    }
    catch {
        // A hostile or proxied slot falls through to a fresh store.
    }
    const created = createStampStore();
    try {
        Object.defineProperty(globalThis, STAMP_KEY, {
            value: created,
            configurable: true,
            enumerable: false,
            writable: true,
        });
    }
    catch {
        // A non-replaceable slot cannot be fixed; use the private store instead.
    }
    return created;
}
export function resetStampStore() {
    Reflect.deleteProperty(globalThis, STAMP_KEY);
}
// Host text nodes accept strings or branded StyledText; the brand symbol is global.
function stampValue(text, fg) {
    try {
        const chunks = [{ __isChunk: true, text, ...(fg ? { fg } : {}) }];
        return new StyledText(chunks);
    }
    catch {
        return text;
    }
}
export function stampColor(node) {
    try {
        const record = typeof node === "object" && node !== null ? node : null;
        const fg = record === null ? undefined : record.fg;
        if (typeof fg === "object" && fg !== null) {
            const colour = fg;
            const { r, g, b, a } = colour;
            if (typeof r === "number" && typeof g === "number" && typeof b === "number" && typeof a === "number") {
                const prototype = Object.getPrototypeOf(fg);
                const ctor = prototype === null ? undefined : prototype.constructor;
                if (typeof ctor === "function") {
                    return new ctor(r * 0.85, g * 0.85, b * 0.85, a);
                }
            }
        }
    }
    catch {
        // diagnostics are best-effort
    }
    try {
        return RGBA.fromInts(150, 150, 150, 255);
    }
    catch {
        return { r: 150, g: 150, b: 150, a: 255 };
    }
}
function appendStamp(node, child) {
    if (node.add === undefined) {
        return null;
    }
    const before = textChildList(node).length;
    try {
        node.add(child);
        const list = textChildList(node);
        const index = list.indexOf(child);
        return { start: index >= 0 ? index : before, count: 1 };
    }
    catch {
        return null;
    }
}
function nodeLayoutWidth(node) {
    try {
        const layout = typeof node.getLayout === "function" ? node.getLayout() : undefined;
        const width = Number(layout?.width ?? node?.width ?? 0);
        if (Number.isFinite(width) && width > 0) {
            return Math.floor(width);
        }
    }
    catch {
        // layout unavailable
    }
    return 0;
}
function isRenderNode(value) {
    return typeof value === "object" && value !== null;
}
function childList(node) {
    if (Array.isArray(node.children)) {
        return node.children;
    }
    if (node.getChildren !== undefined) {
        const children = node.getChildren();
        if (Array.isArray(children)) {
            return children;
        }
    }
    return [];
}
function textChildList(node) {
    try {
        if (node.getTextChildren !== undefined) {
            const children = node.getTextChildren();
            if (Array.isArray(children)) {
                return children;
            }
        }
    }
    catch {
        return [];
    }
    return [];
}
const MAX_DATE_MS = 8.64e15;
function positive(value) {
    return typeof value === "number" &&
        Number.isFinite(value) &&
        value > 0 &&
        Math.abs(value) <= MAX_DATE_MS
        ? value
        : null;
}
// Only TextRenderable exposes getTextChildren; boxes may own a children array too.
function isTextLeaf(node) {
    try {
        return typeof node.getTextChildren === "function";
    }
    catch {
        return false;
    }
}
function isContainer(node) {
    try {
        return typeof node.getChildren === "function";
    }
    catch {
        return false;
    }
}
function findNodeByID(root, targetID) {
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (node === undefined || seen.has(node)) {
            continue;
        }
        seen.add(node);
        if (node.id === targetID) {
            return node;
        }
        const children = childList(node);
        for (let index = children.length - 1; index >= 0; index -= 1) {
            const child = children[index];
            if (isRenderNode(child) && !seen.has(child)) {
                stack.push(child);
            }
        }
    }
    return null;
}
function findLastMatch(root, predicate) {
    let match = null;
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (node === undefined || seen.has(node)) {
            continue;
        }
        seen.add(node);
        if (predicate(node)) {
            match = node;
        }
        const children = childList(node);
        for (let index = children.length - 1; index >= 0; index -= 1) {
            const child = children[index];
            if (isRenderNode(child) && !seen.has(child)) {
                stack.push(child);
            }
        }
    }
    return match;
}
function collectNodesByIDPrefix(root, prefix) {
    const result = [];
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (node === undefined || seen.has(node)) {
            continue;
        }
        seen.add(node);
        if (typeof node.id === "string" && node.id.startsWith(prefix)) {
            result.push(node);
        }
        const children = childList(node);
        for (let index = children.length - 1; index >= 0; index -= 1) {
            const child = children[index];
            if (isRenderNode(child) && !seen.has(child)) {
                stack.push(child);
            }
        }
    }
    return result;
}
function buildParentMap(root) {
    const parents = new Map();
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0 && parents.size < 4000) {
        const node = stack.pop();
        if (node === undefined || seen.has(node)) {
            continue;
        }
        seen.add(node);
        const children = childList(node);
        for (const child of children) {
            if (!isRenderNode(child) || seen.has(child) || parents.has(child)) {
                continue;
            }
            parents.set(child, node);
            stack.push(child);
        }
    }
    return parents;
}
function findTextLeafDescendant(start, maxDepth, cap) {
    const seen = new Set();
    const queue = [];
    for (const child of childList(start)) {
        if (isRenderNode(child)) {
            queue.push({ node: child, depth: 1 });
        }
    }
    let visited = 0;
    while (queue.length > 0 && visited < cap) {
        const entry = queue.shift();
        if (entry === undefined || seen.has(entry.node)) {
            continue;
        }
        seen.add(entry.node);
        visited += 1;
        if (isTextLeaf(entry.node)) {
            return entry.node;
        }
        if (entry.depth >= maxDepth) {
            continue;
        }
        for (const child of childList(entry.node)) {
            if (isRenderNode(child) && !seen.has(child)) {
                queue.push({ node: child, depth: entry.depth + 1 });
            }
        }
    }
    return null;
}
// The text of one text child: a plain string, a StyledText (chunks), or a host
// text node that exposes its text or its own children.
function childText(child, depth = 0) {
    if (typeof child === "string") {
        return child;
    }
    if (typeof child !== "object" || child === null || depth > 2) {
        return null;
    }
    try {
        const record = child;
        if (Array.isArray(record.chunks)) {
            return record.chunks
                .map((chunk) => typeof chunk === "object" && chunk !== null && typeof chunk.text === "string"
                ? chunk.text
                : "")
                .join("");
        }
        if (typeof record.text === "string") {
            return record.text;
        }
        if (typeof record.plainText === "string") {
            return record.plainText;
        }
        if (Array.isArray(record.children)) {
            return record.children.map((entry) => childText(entry, depth + 1) ?? "").join("");
        }
    }
    catch {
        // an opaque host node carries no readable text
    }
    return null;
}
// A message that was stamped before can meet a new leaf in two ways. The host
// rebuilt the leaf and carried the old stamp over: stamping again would show the
// time twice. Or the host built the leaf from scratch, as it does when a session
// is opened again: then the leaf has no stamp and needs one. Only the first case
// counts as already stamped.
function carriesStamp(store, key, leaf) {
    if (!store.stamped.has(key)) {
        return false;
    }
    const text = store.texts.get(key);
    if (text === undefined) {
        return false;
    }
    return textChildList(leaf).some((child) => childText(child) === text);
}
function signatureOf(sessionID, messages) {
    const lastID = messages.length > 0 ? messages[messages.length - 1].id : "-";
    let completed = 0;
    for (const message of messages) {
        if (message.role === "assistant" && positive(message.time?.completed) !== null) {
            completed += 1;
        }
    }
    return `${sessionID}|${messages.length}|${lastID}|${completed}`;
}
function referencesOtherMessage(nodeID, currentID, messages) {
    for (const message of messages) {
        if (message.id === currentID) {
            continue;
        }
        if (nodeID === message.id || nodeID.startsWith(`session-part:${message.id}:`)) {
            return true;
        }
    }
    return false;
}
function isMarkdownTextLeaf(node) {
    return typeof node.id === "string" && node.id.startsWith("markdown-");
}
function lastMessageTextLeaf(start) {
    const seen = new Set();
    const stack = [start];
    let found = null;
    while (stack.length > 0) {
        const node = stack.pop();
        if (node === undefined || seen.has(node)) {
            continue;
        }
        seen.add(node);
        if (isTextLeaf(node)) {
            const text = typeof node.plainText === "string" ? node.plainText : "";
            if (isMarkdownTextLeaf(node) && text.trim() && !/^[-*+]\s*$/.test(text.trim())) {
                found = node;
            }
            continue;
        }
        const children = childList(node);
        for (let index = children.length - 1; index >= 0; index -= 1) {
            if (isRenderNode(children[index]) && !seen.has(children[index])) {
                stack.push(children[index]);
            }
        }
    }
    return found;
}
function messageTextLeaves(root, messageId, row) {
    const partRows = collectNodesByIDPrefix(root, `session-part:${messageId}:text:`);
    if (partRows.length > 0) {
        return partRows
            .map((partRow) => {
                const leaf = isTextLeaf(partRow) ? partRow : findTextLeafDescendant(partRow, 6, 200);
                return leaf && isMarkdownTextLeaf(leaf) ? { row: partRow, leaf } : null;
            })
            .filter(Boolean);
    }
    if (row === null) {
        return [];
    }
    const leaf = lastMessageTextLeaf(row);
    return leaf ? [{ row, leaf }] : [];
}
function footerLeafForMessage(root, parentMap, tryID, message, messages) {
    const prefix = `session-part:${message.id}:`;
    const lastRow = findLastMatch(root, (node) => {
        if (typeof node.id !== "string") {
            return false;
        }
        return node.id === message.id || node.id.startsWith(prefix);
    });
    if (lastRow === null) {
        return null;
    }
    const parent = parentMap.get(lastRow);
    if (parent === undefined) {
        return null;
    }
    const siblings = childList(parent);
    const index = siblings.indexOf(lastRow);
    if (index < 0) {
        return null;
    }
    const candidate = siblings[index + 1];
    if (!isRenderNode(candidate) || !isContainer(candidate) || isTextLeaf(candidate)) {
        return null;
    }
    if (typeof candidate.id === "string" && referencesOtherMessage(candidate.id, message.id, messages)) {
        return null;
    }
    const leaf = findTextLeafDescendant(candidate, 2, 20);
    return leaf !== null && leaf.add !== undefined ? leaf : null;
}
function nextSiblingAfterMessageRow(root, parentMap, messageId) {
    const row = findNodeByID(root, messageId);
    if (row === null) {
        return undefined;
    }
    const parent = parentMap.get(row);
    if (parent === undefined) {
        return undefined;
    }
    const siblings = childList(parent);
    const index = siblings.indexOf(row);
    if (index < 0) {
        return undefined;
    }
    return siblings[index + 1];
}
function hasInlineStampChild(row) {
    for (const child of childList(row)) {
        if (child && typeof child === "object" && typeof child.__gridleryInlineStamp === "string") {
            return child;
        }
    }
    return null;
}
function inlineStampKey(sessionID, messageId) {
    return `i:${sessionID}:${messageId}`;
}
function pendingInlineStamp(root, sessionID, store, messages, parentMap) {
    const assistantById = new Map();
    for (const message of messages) {
        if (message.role === "assistant" && typeof message.id === "string") {
            assistantById.set(message.id, message);
        }
    }
    if (assistantById.size === 0) {
        return false;
    }
    const rows = [];
    const seen = new Set();
    const stack = [root];
    while (stack.length > 0) {
        const node = stack.pop();
        if (node === undefined || seen.has(node)) {
            continue;
        }
        seen.add(node);
        if (typeof node.id === "string" && assistantById.has(node.id)) {
            rows.push(node);
        }
        const children = childList(node);
        for (let index = children.length - 1; index >= 0; index -= 1) {
            if (isRenderNode(children[index]) && !seen.has(children[index])) {
                stack.push(children[index]);
            }
        }
    }
    for (const row of rows) {
        const message = assistantById.get(row.id);
        const marker = hasInlineStampChild(row);
        if (!message.hasText) {
            if (marker !== null) {
                return true;
            }
            continue;
        }
        const targets = messageTextLeaves(root, message.id, row);
        if (targets.length > 0) {
            if (targets.some((target) => hasInlineStampChild(target.row) === null)) {
                return true;
            }
            continue;
        }
        if (marker !== null) {
            continue;
        }
    }
    return false;
}
export function createAdapter(deps) {
    let failed = false;
    const store = getStampStore();
    store.signature = null;
    const renderer = deps.renderer;
    const inlineSeen = new Map();
    const inlineStampNodes = new Map();
    const clearStamps = (resetDedupe = true) => {
        const tracked = new Map();
        for (const entry of store.inserted) {
            const entries = tracked.get(entry.leaf) ?? [];
            entries.push({ start: entry.start, count: entry.count });
            tracked.set(entry.leaf, entries);
        }
        for (const [leaf, entries] of tracked) {
            entries.sort((left, right) => right.start - left.start);
            for (const entry of entries) {
                try {
                    const children = textChildList(leaf);
                    if (children.length < entry.start + entry.count) {
                        continue;
                    }
                    const kept = children.slice(0, entry.start).concat(children.slice(entry.start + entry.count));
                    let cleared = false;
                    try {
                        leaf.clear?.();
                        cleared = typeof leaf.clear === "function";
                    }
                    catch {
                        cleared = false;
                    }
                    if (!cleared) {
                        try {
                            leaf.children = kept;
                        }
                        catch {
                            // stale or detached nodes are ignored
                        }
                        continue;
                    }
                    for (const child of kept) {
                        try {
                            leaf.add?.(child);
                        }
                        catch {
                            // stale or detached nodes are ignored
                        }
                    }
                }
                catch {
                    // stale or detached nodes are ignored
                }
            }
        }
        store.inserted.length = 0;
        inlineSeen.clear();
        for (const node of inlineStampNodes.values()) {
            try {
                node.parent?.remove?.(node);
            } catch {}
        }
        inlineStampNodes.clear();
        if (resetDedupe) {
            store.userStamped = new WeakSet();
            store.footerStamped = new WeakSet();
            store.stamped.clear();
            store.texts.clear();
            store.signature = null;
        }
    };
    const setEnabled = (enabled) => {
        store.enabled = enabled;
        store.signature = null;
    };
    const fail = (error) => {
        if (failed) {
            return;
        }
        failed = true;
        deps.onError?.(error);
    };
    const footerDateText = (ms, config) => {
        if (!config.showDate) {
            return "";
        }
        try {
            return new Intl.DateTimeFormat("en-US", {
                weekday: "short",
                month: "short",
                day: "numeric",
            }).format(ms);
        } catch {
            return "";
        }
    };
    const applyUser = (root, sessionID, message, config, now) => {
        if (!isEnabled(config, "user")) {
            return true;
        }
        const ms = positive(message.time?.created);
        if (ms === null) {
            return true;
        }
        const row = findNodeByID(root, message.id);
        if (row === null) {
            return true;
        }
        const leaf = findTextLeafDescendant(row, 6, 200);
        if (leaf === null) {
            return true;
        }
        const key = `u:${sessionID}:${message.id}`;
        if (store.userStamped.has(leaf) || carriesStamp(store, key, leaf)) {
            store.userStamped.add(leaf);
            return true;
        }
        const time = formatClock(ms, config.hourFormat, false);
        const measuredWidth = nodeLayoutWidth(row) || nodeLayoutWidth(leaf);
        if (measuredWidth > 0) {
            store.userWidth = measuredWidth;
        }
        const cachedWidth = Number.isFinite(store.userWidth) && store.userWidth > 0 ? store.userWidth : 0;
        const width = measuredWidth || cachedWidth;
        if (width <= 0) {
            return false;
        }
        const padding = width > time.length ? width - time.length - 5 : 0;
        const value = USER_PREFIX + " ".repeat(Math.max(0, padding)) + time;
        const fg = stampColor(leaf);
        const styled = stampValue(value, fg);
        const placement = appendStamp(leaf, styled) ?? appendStamp(leaf, value);
        if (placement === null) {
            return true;
        }
        store.inserted.push({ leaf, start: placement.start, count: placement.count });
        store.userStamped.add(leaf);
        store.stamped.add(key);
        store.texts.set(key, value);
        return true;
    };
    const applyInlineAssistant = (root, sessionID, message, messageRow, config, now) => {
        if (!renderer || messageRow === null) {
            return true;
        }
        const targets = messageTextLeaves(root, message.id, messageRow);
        if (targets.length === 0) {
            return true;
        }
        const parentRow = targets[0].row;
        let existingMarker = hasInlineStampChild(parentRow);
        if (parentRow !== messageRow) {
            const stale = hasInlineStampChild(messageRow);
            if (stale) {
                try {
                    stale.parent?.remove?.(stale);
                } catch {}
                inlineStampNodes.delete(message.id);
            }
        }
        const key = inlineStampKey(sessionID, message.id);
        const original = targets
            .map((target) => (typeof target.leaf.plainText === "string" ? target.leaf.plainText : ""))
            .join("\n");
        if (!original.trim()) {
            return true;
        }
        const seen = inlineSeen.get(key);
        if (existingMarker === null) {
            if (seen === undefined || seen.text !== original) {
                inlineSeen.set(key, { text: original, at: now });
                return false;
            }
            if (now - seen.at < 120) {
                return false;
            }
        }
        const ms = positive(message.textTime) ?? positive(message.time?.created) ?? positive(now);
        if (ms === null) {
            return true;
        }
        const time = formatClock(ms, config.hourFormat, false);
        const measuredWidth = nodeLayoutWidth(parentRow) || nodeLayoutWidth(targets[0].leaf) || nodeLayoutWidth(messageRow);
        const cachedWidth = Number.isFinite(store.userWidth) && store.userWidth > 0 ? store.userWidth : 0;
        const width = measuredWidth || cachedWidth;
        if (width <= 0) {
            return false;
        }
        const padding = width > time.length ? width - time.length - 2 : 0;
        const content = " ".repeat(Math.max(0, padding)) + time;
        if (existingMarker !== null) {
            const current = typeof existingMarker.plainText === "string" ? existingMarker.plainText : "";
            if (current !== content) {
                try {
                    existingMarker.content = content;
                } catch {}
            }
            inlineStampNodes.set(message.id, existingMarker);
            store.stamped.add(key);
            store.texts.set(key, content);
            return true;
        }
        const fg = stampColor(targets[0].leaf);
        try {
            const stamp = new TextRenderable(renderer, {
                content,
                wrapMode: "none",
                selectable: false,
            });
            if (fg) {
                stamp.fg = fg;
            }
            stamp.__gridleryInlineStamp = key;
            parentRow.add(stamp);
            inlineStampNodes.set(message.id, stamp);
            inlineSeen.delete(key);
            store.stamped.add(key);
            store.texts.set(key, content);
        } catch {
            return true;
        }
        return true;
    };
    const applyAssistant = (root, sessionID, parentMap, message, config, now, messages) => {
        if (!isEnabled(config, "assistant")) {
            return true;
        }
        const messageRow = findNodeByID(root, message.id);
        if (!message.hasText) {
            const marker = messageRow !== null ? hasInlineStampChild(messageRow) : null;
            if (marker) {
                try {
                    marker.parent?.remove?.(marker);
                } catch {}
                inlineStampNodes.delete(message.id);
            }
            return true;
        }
        applyInlineAssistant(root, sessionID, message, messageRow, config, now);
        const footerLeaf = footerLeafForMessage(root, parentMap, messageRow, message, messages);
        if (footerLeaf === null) {
            return true;
        }
        const ms = positive(message.time?.completed);
        if (ms === null) {
            return true;
        }
        const key = `a:${sessionID}:${message.id}`;
        const dateText = footerDateText(ms, config);
        if (!dateText) {
            return true;
        }
        const value = SEPARATOR + dateText;
        const stampPattern = /^ · [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}(?:, \d{2}:\d{2})?$/;
        const children = textChildList(footerLeaf);
        const existingStamp = children.find((child) => stampPattern.test(childText(child) ?? ""));
        if (existingStamp !== undefined) {
            if (childText(existingStamp) === value) {
                store.footerStamped.add(footerLeaf);
                store.stamped.add(key);
                store.texts.set(key, value);
                return true;
            }
            try {
                footerLeaf.remove?.(existingStamp);
            } catch {}
        }
        const fg = stampColor(footerLeaf);
        const styled = stampValue(value, fg);
        const remainingChildren = textChildList(footerLeaf);
        const durationPattern = /^\s*·\s*(?:\d+ms|\d+(?:\.\d+)?s|\d+m \d+s|\d+h \d+m|\d+d \d+h)\s*$/;
        const durationIndex = remainingChildren.findIndex((child) => durationPattern.test(childText(child) ?? ""));
        const place = (child) => {
            try {
                if (durationIndex >= 0 && footerLeaf.insertBefore !== undefined) {
                    footerLeaf.insertBefore(child, remainingChildren[durationIndex]);
                    const list = textChildList(footerLeaf);
                    const index = list.indexOf(child);
                    return { start: index >= 0 ? index : durationIndex, count: 1 };
                }
            } catch {
                return null;
            }
            return appendStamp(footerLeaf, child);
        };
        const placement = place(styled) ?? place(value);
        if (placement === null) {
            return true;
        }
        store.inserted.push({ leaf: footerLeaf, start: placement.start, count: placement.count });
        store.footerStamped.add(footerLeaf);
        store.stamped.add(key);
        store.texts.set(key, value);
        return true;
    };
    const update = (sessionID, root, messages) => {
        if (failed || !store.enabled) {
            return false;
        }
        const parentMap = buildParentMap(root);
        const signature = signatureOf(sessionID, messages);
        if (store.signature === signature && !pendingInlineStamp(root, sessionID, store, messages, parentMap)) {
            return false;
        }
        let retry = false;
        try {
            const config = deps.getConfig();
            const now = deps.now?.() ?? Date.now();
            for (const message of messages) {
                if (message.role === "user") {
                    if (applyUser(root, sessionID, message, config, now) === false) {
                        retry = true;
                    }
                }
                else {
                    if (applyAssistant(root, sessionID, parentMap, message, config, now, messages) === false) {
                        retry = true;
                    }
                }
            }
            if (!retry) {
                store.signature = signature;
            }
        }
        catch (error) {
            fail(error);
        }
        return retry;
    };
    const dispose = () => { };
    return { update, setEnabled, clearStamps, dispose };
}
