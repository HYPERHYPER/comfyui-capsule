// ComfyUI frontend extension for the Capsule custom node.
//
// Behavior:
//   - On CapsuleVideoRender, adds a "📥 Load template fields" button (manual trigger)
//   - Auto-fetches the schema (debounced) whenever project_id or api_key changes
//     and both are non-empty; skips if the project_id hasn't actually changed
//     since the last successful fetch
//   - For each schema field, adds a real widget to the node
//   - Dynamic widgets are NOT serialized (serialize: false); their values
//     are mirrored into the `inputs_json` widget, which IS serialized
//   - On workflow reload, rebuilds form widgets from saved inputs_json so
//     the user sees their values without re-clicking Load
//
// Schema shape expected (confirmed against project 6a087e2a66a340cf14b8d4e1):
//   { "inputs": [ { "key": "...", "type": "text"|..., "label": "...", "default": "..." }, ... ] }
// Other shapes are also accepted defensively (see normalizeSchema).

import { app } from "../../scripts/app.js";

const AUTOFETCH_DEBOUNCE_MS = 600;
// The only widget left in INPUT_TYPES that the user shouldn't see. It
// serves as the bridge that carries dynamic template-field values from
// the frontend to the Python backend at execution time.
const HIDDEN_FIELD_NAMES = ["inputs_json"];

// Hide a widget without changing its `type`. Earlier we used
// `type = "converted-widget"`, but some ComfyUI builds interpret that as
// "this widget has been promoted to a node input socket" and render a
// dangling input slot on the left side of the node. To avoid that we
// keep the original type and just disable rendering / interaction:
// - draw is a no-op so the canvas portion isn't painted
// - computeSize returns [0, -4] so the node reserves no vertical space
// - mouse returns false so click hit-tests don't fire
// - any DOM-backed element (multiline textareas) is hidden via CSS
function hideWidget(w) {
    if (w._capsuleHidden) return;
    w._capsuleHidden = true;
    w._origComputeSize = w.computeSize;
    w._origDraw = w.draw;
    w._origMouse = w.mouse;
    w.computeSize = () => [0, -4];
    w.draw = function () {};
    w.mouse = function () { return false; };
    const el = w.inputEl || w.element;
    if (el) {
        w._origDisplay = el.style.display;
        w._origHidden = el.hidden;
        el.style.display = "none";
        el.hidden = true;
    }
}

function showWidget(w) {
    if (!w._capsuleHidden) return;
    w._capsuleHidden = false;
    if (w._origComputeSize) w.computeSize = w._origComputeSize;
    if (w._origDraw) w.draw = w._origDraw;
    if (w._origMouse) w.mouse = w._origMouse;
    const el = w.inputEl || w.element;
    if (el) {
        if (w._origDisplay !== undefined) el.style.display = w._origDisplay;
        if (w._origHidden !== undefined) el.hidden = w._origHidden;
    }
}

function normalizeSchema(schema) {
    let fields = [];
    if (Array.isArray(schema)) {
        fields = schema;
    } else if (schema && Array.isArray(schema.inputs)) {
        fields = schema.inputs;
    } else if (schema && Array.isArray(schema.fields)) {
        fields = schema.fields;
    } else if (schema && typeof schema === "object") {
        fields = Object.entries(schema).map(([k, v]) => ({
            key: k,
            ...(typeof v === "object" ? v : { default: v }),
        }));
    }
    return fields
        .map((f) => ({
            key: f.key || f.name || f.id,
            label: f.label || f.name || f.key || f.id,
            type: (f.type || "text").toString().toLowerCase(),
            default: f.default ?? f.defaultValue ?? "",
        }))
        .filter((f) => f.key);
}

app.registerExtension({
    name: "capsule.dynamic_fields",

    settings: [
        {
            id: "Capsule.APIKey",
            name: "Capsule API Key",
            type: "text",
            defaultValue: "",
            tooltip:
                "Your Capsule Studio API key. Stored in this user's ComfyUI " +
                "settings; never written into workflow JSON.",
            onChange: () => {
                // When the user updates the key in Settings, re-trigger
                // auto-fetch on every CapsuleVideoRender on the canvas.
                for (const node of app.graph?._nodes ?? []) {
                    if (node.type === "CapsuleVideoRender" && node._scheduleAutoFetch) {
                        node._capsuleLastFetched = null;
                        node._scheduleAutoFetch();
                    }
                }
            },
        },
    ],

    async beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "CapsuleVideoRender") return;

        // ---- Lifecycle ------------------------------------------------------

        const origOnNodeCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = origOnNodeCreated ? origOnNodeCreated.apply(this, arguments) : undefined;
            this._capsuleDynamicWidgets = [];
            this._capsuleAutoFetchTimer = null;
            this._capsuleLastFetched = null; // last project_id fetched against
            this._addCapsuleButton();
            this._wireAutoFetch();
            this._addVideoPreview();
            this._hideInternalFields();
            this._maintainBottomOrder();
            // Default width — only applied for fresh nodes; onConfigure
            // restores the saved size for nodes loaded from a workflow.
            this.size = [400, this.size[1]];
            return r;
        };

        // Rebuild form widgets from saved inputs_json after a workflow loads
        const origOnConfigure = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            if (origOnConfigure) origOnConfigure.apply(this, arguments);
            const node = this;
            setTimeout(() => {
                const w = node._getWidget("inputs_json");
                if (!w) return;
                let obj;
                try { obj = JSON.parse(w.value || "{}"); } catch (e) { return; }
                const keys = Object.keys(obj);
                if (keys.length > 0) {
                    const synthetic = keys.map((k) => ({
                        key: k,
                        label: k,
                        type:
                            typeof obj[k] === "number" ? "number" :
                            typeof obj[k] === "boolean" ? "boolean" : "text",
                        default: obj[k],
                    }));
                    node._buildDynamicWidgets(synthetic);
                }
                // Mark current project_id as "already fetched" so the auto-fetch
                // watcher doesn't re-hit the API on load. The widgets came from
                // inputs_json, not a fresh API call, but the user sees the same
                // result either way — they can hit the button to force-refresh.
                const pid = node._getWidget("project_id")?.value || "";
                if (pid) node._capsuleLastFetched = pid;
                // Defensive: ensure internal fields stay hidden even on
                // workflow load (onNodeCreated may have raced with restore).
                node._hideInternalFields();
            }, 0);
        };

        // ---- Helpers --------------------------------------------------------

        nodeType.prototype._getWidget = function (name) {
            return this.widgets?.find((w) => w.name === name);
        };

        nodeType.prototype._syncInputsJson = function () {
            const target = this._getWidget("inputs_json");
            if (!target) return;
            const obj = {};
            for (const w of this._capsuleDynamicWidgets) {
                const v = w.value;
                if (v === undefined || v === null || v === "") continue;
                obj[w._capsuleKey] = v;
            }
            target.value = JSON.stringify(obj, null, 2);
            app.graph.setDirtyCanvas(true, true);
        };

        nodeType.prototype._clearDynamicWidgets = function () {
            for (const w of this._capsuleDynamicWidgets) {
                const i = this.widgets.indexOf(w);
                if (i > -1) this.widgets.splice(i, 1);
            }
            this._capsuleDynamicWidgets = [];
        };

        nodeType.prototype._buildDynamicWidgets = function (fields) {
            const node = this;
            node._clearDynamicWidgets();

            // Preserve existing values so a re-fetch doesn't clobber user input
            let existing = {};
            try { existing = JSON.parse(node._getWidget("inputs_json")?.value || "{}"); } catch (e) {}

            for (const f of fields) {
                const cur = existing[f.key] ?? f.default ?? "";
                const onChange = () => node._syncInputsJson();
                let widget;

                if (f.type === "number" || f.type === "int" || f.type === "float") {
                    widget = node.addWidget("number", f.label, Number(cur) || 0, onChange, { serialize: false });
                } else if (f.type === "boolean" || f.type === "bool" || f.type === "toggle") {
                    widget = node.addWidget("toggle", f.label, Boolean(cur), onChange, { serialize: false });
                } else {
                    const multi = f.type === "textarea" || f.type === "longtext" || f.type === "richtext";
                    widget = node.addWidget("text", f.label, String(cur ?? ""), onChange, { serialize: false, multiline: multi });
                }
                widget._capsuleKey = f.key;
                node._capsuleDynamicWidgets.push(widget);
            }

            node._syncInputsJson();
            node._maintainBottomOrder();
            app.graph.setDirtyCanvas(true, true);
        };

        // ---- Fetching -------------------------------------------------------

        nodeType.prototype._loadTemplateFields = async function (silent = false) {
            const node = this;
            const projectId = node._getWidget("project_id")?.value || "";
            if (!projectId) {
                if (!silent) alert("Set project_id first.");
                return;
            }
            try {
                // API key is read server-side from ComfyUI settings / env.
                const resp = await fetch("/capsule/template_inputs", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ project_id: projectId }),
                });
                if (!resp.ok) {
                    const errText = await resp.text();
                    if (!silent) alert(`Capsule API error (${resp.status}):\n${errText}`);
                    else console.warn("[Capsule] auto-fetch failed:", resp.status, errText);
                    return;
                }
                const schema = await resp.json();
                const fields = normalizeSchema(schema);
                if (fields.length === 0) {
                    if (!silent) alert("Template returned 0 fields. Raw response in console.");
                    console.log("[Capsule] raw schema:", schema);
                    return;
                }
                node._buildDynamicWidgets(fields);
                node._capsuleLastFetched = projectId;
                console.log(`[Capsule] loaded ${fields.length} field(s) for ${projectId}`);
            } catch (e) {
                if (!silent) alert(`Failed to load template: ${e}`);
                else console.warn("[Capsule] auto-fetch error:", e);
            }
        };

        // ---- Button + Auto-fetch wiring ------------------------------------

        nodeType.prototype._addCapsuleButton = function () {
            const node = this;
            node.addWidget(
                "button",
                "📥 Load template fields",
                null,
                () => node._loadTemplateFields(false),
                { serialize: false }
            );
        };

        nodeType.prototype._hideInternalFields = function () {
            for (const name of HIDDEN_FIELD_NAMES) {
                const w = this._getWidget(name);
                if (w) hideWidget(w);
            }
            // Hidden widgets now contribute 0 height. Reclaim the empty
            // slot space that the node was sized for at creation time.
            // Preserve the user-controlled width.
            this.size = [this.size[0], this.computeSize()[1]];
            app.graph?.setDirtyCanvas?.(true, true);
        };

        // Pins the video preview (a non-serializing DOM widget) to the
        // bottom of node.widgets so it appears below dynamic fields.
        // IMPORTANT: only move serialize:false widgets here — ComfyUI maps
        // INPUT_TYPES values to widgets by their position in node.widgets,
        // so reordering a serialized widget (e.g. inputs_json) would shift
        // every other input's value at execution time. The hidden internal
        // fields stay in their natural INPUT_TYPES positions; they're
        // zero-height when hidden so they don't visually claim space.
        nodeType.prototype._maintainBottomOrder = function () {
            const node = this;
            const w = node._capsulePreviewWidget;
            if (!w) return;
            const i = node.widgets.indexOf(w);
            if (i < 0 || i === node.widgets.length - 1) return;
            node.widgets.splice(i, 1);
            node.widgets.push(w);
        };

        // ---- Video preview --------------------------------------------------

        nodeType.prototype._addVideoPreview = function () {
            const node = this;
            const wrapper = document.createElement("div");
            wrapper.style.padding = "4px 0";
            wrapper.style.boxSizing = "border-box";

            const video = document.createElement("video");
            video.controls = true;
            video.style.width = "100%";
            video.style.maxHeight = "240px";
            video.style.background = "#000";
            video.style.borderRadius = "4px";
            video.style.objectFit = "contain";
            wrapper.appendChild(video);

            node._capsulePreviewVideo = video;
            const widget = node.addDOMWidget("preview", "video", wrapper, {
                serialize: false,
            });
            node._capsulePreviewWidget = widget;
            hideWidget(widget); // empty until execution
        };

        nodeType.prototype._showVideoPreview = function (src) {
            if (!this._capsulePreviewVideo || !this._capsulePreviewWidget) return;
            this._capsulePreviewVideo.src = src;
            showWidget(this._capsulePreviewWidget);
            app.graph.setDirtyCanvas(true, true);
        };

        const origOnExecuted = nodeType.prototype.onExecuted;
        nodeType.prototype.onExecuted = function (message) {
            if (origOnExecuted) origOnExecuted.apply(this, arguments);
            const info = message?.capsule_video?.[0];
            if (!info) return;
            let src;
            if (info.has_local && info.filename) {
                const params = new URLSearchParams({
                    filename: info.filename,
                    subfolder: info.subfolder || "",
                    type: info.type || "output",
                });
                src = `/view?${params.toString()}`;
            } else if (info.cloud_url) {
                src = info.cloud_url;
            }
            if (src) this._showVideoPreview(src);
        };

        // Watch project_id. On change, schedule a debounced silent fetch.
        // (API key lives in ComfyUI settings now, not a widget — its onChange
        // handler triggers a re-fetch from the settings panel.)
        nodeType.prototype._wireAutoFetch = function () {
            const node = this;
            const w = node._getWidget("project_id");
            if (!w) return;
            const origCallback = w.callback;
            w.callback = function (value) {
                if (origCallback) origCallback.call(this, value);
                node._scheduleAutoFetch();
            };
        };

        nodeType.prototype._scheduleAutoFetch = function () {
            const node = this;
            if (node._capsuleAutoFetchTimer) clearTimeout(node._capsuleAutoFetchTimer);
            node._capsuleAutoFetchTimer = setTimeout(() => {
                const pid = node._getWidget("project_id")?.value || "";
                if (!pid) return;
                if (node._capsuleLastFetched === pid) return;
                node._loadTemplateFields(true /* silent */);
            }, AUTOFETCH_DEBOUNCE_MS);
        };
    },
});
