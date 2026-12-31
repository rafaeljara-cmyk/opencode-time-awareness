import { BoxRenderable, TextAttributes, TextRenderable } from "@opentui/core";
import { formatElapsed } from "./session-summary.js";
import { formatClock } from "./timestamps.js";
const TITLE = "Session Timestamp";
const LABELS = ["Started", "Last", "Duration"];
export function sessionPanelRows(summary, config, now, zone = {}) {
    if (summary === null || !config.showSessionPanel) {
        return [];
    }
    const header = config.panelCollapsed ? `▸ ${TITLE}` : `▾ ${TITLE}`;
    if (config.panelCollapsed) {
        return [header];
    }
    const age = formatElapsed(Math.max(0, now - summary.lastActivityAt));
    return [
        header,
        formatClock(summary.startedAt, config.hourFormat, false, zone),
        `${formatClock(summary.lastActivityAt, config.hourFormat, false, zone)} (${age} ago)`,
        formatElapsed(summary.elapsedMs),
    ];
}
function setContent(node, content) {
    if (String(node.content) !== content) {
        node.content = content;
    }
}
export function createSessionPanel(renderer, options) {
    let view = null;
    try {
        const box = new BoxRenderable(renderer, { flexDirection: "column", gap: 0, visible: false });
        const header = new TextRenderable(renderer, {
            content: "",
            attributes: TextAttributes.BOLD,
            selectable: false,
            onMouseUp: (event) => {
                if (event.button === 0) {
                    options.onToggle();
                }
            },
        });
        const details = new BoxRenderable(renderer, { flexDirection: "column", gap: 0 });
        box.add(header);
        box.add(details);
        const metrics = LABELS.map((name) => {
            const row = new BoxRenderable(renderer, { flexDirection: "row", justifyContent: "space-between", gap: 1 });
            const label = new TextRenderable(renderer, { content: name, wrapMode: "none", flexShrink: 0 });
            const value = new TextRenderable(renderer, { content: "", wrapMode: "none", textAlign: "right", truncate: true });
            row.add(label);
            row.add(value);
            details.add(row);
            return { label, value };
        });
        view = { box, header, details, metrics };
    }
    catch {
        // a broken renderer must not break registration
    }
    return {
        nodes: view === null ? [] : [view.box],
        update(rows) {
            if (view === null || view.box.isDestroyed) {
                return;
            }
            const { box, header, details, metrics } = view;
            try {
                box.visible = rows.length > 0;
                details.visible = rows.length > 1;
                const { base, muted } = options.textColors;
                header.fg = base;
                setContent(header, rows[0] ?? "");
                for (const [index, { label, value }] of metrics.entries()) {
                    label.fg = muted;
                    value.fg = base;
                    setContent(value, rows[index + 1] ?? "");
                }
            }
            catch {
                // a hostile node must not break the frame
            }
        },
    };
}
