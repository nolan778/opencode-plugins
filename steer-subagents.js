// OpenCode v1.19.6 TUI plugin. Put this file beside tui.json and add
// "./steer-subagents.js" to its plugin array. F7 opens the recipient list.
const HOTKEY = "f7"
const COMMAND = "session.steer_subagents"
const ALL = "broadcast"
const running = status => status?.type === "busy" || status?.type === "retry"
const clean = value => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim()
const short = (value, n) => value.length > n ? value.slice(0, n - 1) + "…" : value
const scope = s => ({ directory: s.directory, workspace: s.workspaceID })
const request = { throwOnError: true }

async function data(call) {
  const result = await call
  if (result?.error || result?.data == null) throw new Error("No confirmed response")
  return result.data
}

export default {
  id: "steer-subagents",
  async tui(api) {
    const { dialog } = api.ui
    const sessions = api.state.session
    const toast = (message, variant = "info") => api.ui.toast({ message, variant, duration: 5000 })
    let active
    let disposed = false

    // If a child finishes and is reused while the user is typing, do not
    // send the old instructions to its next run.
    function finished(id) {
      if (id && active) active.ended.add(id)
    }
    api.event.on("session.status", ({ properties: p }) => {
      if (p.status?.type === "idle") finished(p.sessionID)
    })
    api.event.on("session.deleted", ({ properties: p }) => finished(p.info?.id))
    api.lifecycle.onDispose(() => {
      disposed = true
      active = undefined
    })

    function viewID() {
      const route = api.route.current
      return route.name === "session" ? route.params?.sessionID : undefined
    }

    function rootOf(view) {
      let s = view && sessions.get(view)
      const seen = new Set()
      while (s?.parentID && !seen.has(s.id)) {
        seen.add(s.id)
        s = sessions.get(s.parentID)
      }
      return s?.id && !s.parentID ? s : undefined
    }

    function sameView(ctx) {
      if (disposed || ctx !== active || viewID() !== ctx.view) return false
      const root = rootOf(ctx.view)
      return root?.id === ctx.rootID && root.directory === ctx.location.directory &&
        root.workspaceID === ctx.location.workspace
    }

    async function discover(ctx) {
      // Use the server status map so completed tasks in the session history
      // don't become recipients. Only follow parent links to this conversation.
      const client = api.client.session
      const [direct, states] = await Promise.all([
        data(client.children({ ...ctx.location, sessionID: ctx.rootID }, request)),
        data(client.status(ctx.location, request)),
      ])
      const known = new Map(direct.filter(s => s.parentID === ctx.rootID).map(s => [s.id, s]))
      const cache = new Map()
      async function lookup(id) {
        const local = known.get(id) ?? sessions.get(id)
        if (local) return local
        if (!cache.has(id)) {
          cache.set(id, data(client.get({ ...ctx.location, sessionID: id }, request)))
        }
        return cache.get(id)
      }
      async function child(id) {
        const seen = new Set()
        let next = id
        let target
        while (next !== ctx.rootID) {
          if (!next || seen.has(next)) return
          seen.add(next)
          const s = await lookup(next)
          if (s?.id !== next || !s.parentID || s.workspaceID !== ctx.location.workspace) return
          if (!target) target = s
          next = s.parentID
        }
        if (!target || target.time?.archived != null || ctx.ended.has(id)) return
        const title = clean(target.title).replace(/\s*\(@[^()]+ subagent\)$/, "")
        const agent = clean(target.agent) || "subagent"
        const waiting = sessions.permission(id)?.length ? "permission" :
          sessions.question(id)?.length ? "question" : states[id].type
        return {
          id, parentID: target.parentID, directory: target.directory,
          workspaceID: target.workspaceID, created: target.time?.created ?? 0,
          label: "@" + agent + (title ? " · " + title : ""),
          status: waiting,
        }
      }
      const ids = Object.keys(states).filter(id => id !== ctx.rootID && running(states[id]))
      const found = await Promise.allSettled(ids.map(child))
      const targets = found.flatMap(r => r.status === "fulfilled" && r.value ? [r.value] : [])
        .filter(t => !ctx.ended.has(t.id))
        .sort((a, b) => b.created - a.created || a.id.localeCompare(b.id))
      if (found.some(r => r.status === "rejected") && sameView(ctx)) {
        if (!targets.length) throw new Error("Could not verify session membership")
        toast("Some sessions could not be checked. Only verified recipients are listed.", "warning")
      }
      return targets
    }

    async function prepare(ctx, target) {
      if (ctx.ended.has(target.id)) return
      const s = await data(api.client.session.get({ ...scope(target), sessionID: target.id }, request))
      if (s.id !== target.id || s.parentID !== target.parentID || s.directory !== target.directory ||
          s.workspaceID !== target.workspaceID || s.time?.archived != null || s.revert) return

      // Without an explicit agent the v1 prompt handler chooses the default
      // agent. Preserve the child's identity, provider, model and variant.
      const latest = sessions.messages(s.id)?.findLast(m => m.role === "user")
      const agent = s.agent || latest?.agent
      const modelID = s.model?.id || latest?.model?.modelID
      const providerID = s.model?.providerID || latest?.model?.providerID
      if (!agent || !modelID || !providerID) return
      const variant = s.model ? s.model.variant : latest?.model?.variant
      return {
        ...scope(s), sessionID: s.id, agent, model: { providerID, modelID },
        ...(variant && variant !== "default" ? { variant } : {}),
      }
    }

    async function send(ctx, targets, text) {
      const prepared = await Promise.allSettled(targets.map(t => prepare(ctx, t)))
      if (!sameView(ctx)) return
      // This is the last network read before submission. Never add an agent
      // that wasn't in the picker, even if it started during composition.
      const states = await data(api.client.session.status(ctx.location, request))
      if (!sameView(ctx)) return
      const results = await Promise.all(targets.map(async (target, i) => {
        const entry = prepared[i]
        if (!running(states[target.id]) || ctx.ended.has(target.id)) return "ended"
        if (entry.status !== "fulfilled" || !entry.value) return "skipped"
        try {
          // Save a standard user turn. The existing loop reads it on its
          // next iteration. noReply prevents spawning an independent run.
          const saved = await data(api.client.session.prompt({
            ...entry.value, noReply: true, parts: [{ type: "text", text }],
          }, request))
          return saved.info?.role === "user" && saved.info.sessionID === target.id && saved.info.id
            ? "queued" : "unconfirmed"
        } catch {
          // A dropped response may already have been committed. Never retry it.
          return "unconfirmed"
        }
      }))
      if (disposed) return
      const count = state => results.filter(x => x === state).length
      const queued = count("queued")
      const summary = ["Queued " + queued + "/" + targets.length]
      for (const state of ["ended", "skipped", "unconfirmed"]) {
        if (count(state)) summary.push(count(state) + " " + state)
      }
      if (targets.length === 1) summary.push(short(targets[0].label, 42))
      else if (queued !== targets.length) {
        const missed = targets.filter((_, i) => results[i] !== "queued")
        summary.push("Check " + missed.slice(0, 4).map(t => t.id.slice(-6)).join(", ") +
          (missed.length > 4 ? "…" : ""))
      }
      toast(summary.join(" · "), queued === targets.length ? "success" : "warning")
    }

    function compose(ctx, targets, broadcast) {
      const label = broadcast ? "Broadcast to all active subagents (" + targets.length + ")" :
        "Steer " + short(targets[0].label, 48) + " · " + targets[0].id.slice(-6)
      let sending = false
      let closed = false
      async function submit(value) {
        if (sending || closed || active !== ctx) return
        if (!value.trim()) return toast("Type an instruction or press Esc to cancel.", "warning")
        if (!sameView(ctx)) {
          dialog.clear()
          return toast("Session changed. Nothing sent.", "warning")
        }
        sending = true
        dialog.clear()
        try {
          await send(ctx, targets, value.trim())
          if (!disposed && !sameView(ctx)) toast("Session changed. Check the original session.", "warning")
        } catch {
          if (!disposed) toast("Could not verify active subagents. Nothing sent.", "error")
        } finally {
          if (active === ctx) active = undefined
        }
      }
      dialog.replace(() => api.ui.DialogPrompt({
        title: label,
        placeholder: "What should they do after the current step?",
        onConfirm: submit,
        onCancel: () => dialog.clear(),
      }), () => {
        closed = true
        if (!sending && active === ctx) active = undefined
      })
    }

    async function open() {
      if (disposed || dialog.open) return
      if (active) return toast("Still checking subagents. Please wait.")
      const view = viewID()
      const root = rootOf(view)
      if (!root) return toast("Open a conversation with running subagents first.")
      const ctx = { view, rootID: root.id, location: scope(root), ended: new Set() }
      active = ctx
      let picking = false
      try {
        const targets = await discover(ctx)
        if (!sameView(ctx) || dialog.open) return
        if (!targets.length) return toast("No running subagents in this conversation.")
        const options = targets.map(t => ({
          value: t.id, title: short(t.label, 75), footer: t.status + " · " + t.id.slice(-6),
        }))
        options.push({ value: ALL, title: "Broadcast to all active subagents", footer: String(targets.length) })
        let chosen = false
        function select(option) {
          if (chosen || active !== ctx) return
          if (!sameView(ctx)) {
            dialog.clear()
            return toast("Session changed. Nothing sent.", "warning")
          }
          const broadcast = option.value === ALL
          const list = targets.filter(t => (broadcast || t.id === option.value) && !ctx.ended.has(t.id))
          if (!list.length) {
            dialog.clear()
            return toast("That selection is no longer running. Reopen the list to refresh.")
          }
          chosen = true
          compose(ctx, list, broadcast)
        }
        dialog.replace(() => api.ui.DialogSelect({
          title: "Steer subagents · " + targets.length + " active",
          placeholder: "Find a task or choose Broadcast",
          options, current: targets[0].id, flat: true, onSelect: select,
        }), () => {
          if (!chosen && active === ctx) active = undefined
        })
        picking = true
      } catch {
        if (!disposed) toast("Could not load active subagents. Nothing sent.", "error")
      } finally {
        if (!picking && active === ctx) active = undefined
      }
    }

    api.keymap.registerLayer({
      mode: "base",
      commands: [{ name: COMMAND, title: "Steer active subagents", category: "Session", run: open }],
      bindings: [{ key: HOTKEY, cmd: COMMAND, desc: "Steer active subagents", group: "Session" }],
    })
  },
}
