// OpenCode v1.19.6 terminal plugin. Load from tui.json, not the server plugins folder.
// F6 opens a dialog for the same request the stock session view shows.
// This plugin never grants access, changes rules or sends a new prompt.
export default {
  id: "reject-with-feedback",
  async tui(api) {
    const { dialog } = api.ui
    const sessions = api.state.session
    const pending = new Map()
    const toast = (message, variant = "warning") => api.ui.toast({ message, variant })

    // Track IDs only. Read the current action from the TUI's synchronized state.
    api.event.on("permission.asked", ({ properties: req }, location) => {
      pending.set(req.id, {
        sessionID: req.sessionID,
        directory: location?.directory,
        workspace: location?.workspace,
      })
    })
    api.event.on("permission.replied", ({ properties }) => pending.delete(properties.requestID))

    function currentRequest() {
      const route = api.route.current
      if (route.name !== "session") return
      const id = route.params?.sessionID
      const active = id && sessions.get(id)
      if (!active) return

      // The stock parent view sorts the parent and direct children by ID.
      // In a child view, only target that child.
      const ids = new Set([id])
      if (!active.parentID) {
        for (const { sessionID } of pending.values()) {
          if (sessions.get(sessionID)?.parentID === id) ids.add(sessionID)
        }
      }
      for (const sid of [...ids].sort()) {
        const requests = sessions.permission(sid) ?? []
        const req = requests[0]
        if (!req?.id || req.sessionID !== sid) continue
        const scope = pending.get(req.id)
        const agent = sessions.get(sid)
        return {
          view: id,
          sid,
          id: req.id,
          label: agent.parentID ? "Subagent" : "Main agent",
          action: req.permission,
          pattern: req.patterns?.[0] ?? "",
          directory: agent.directory ?? scope?.directory,
          workspace: agent.workspaceID ?? scope?.workspace,
          queue: requests.map(r => r.id).sort().join(","),
          extra: requests.length - 1,
        }
      }
    }

    function open() {
      if (dialog.open) return
      const target = currentRequest()
      if (!target) return toast("No pending permission found in this session.", "info")

      const clean = s => String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 54)
      const label = target.label + " · " + clean(target.action)
      const detail = target.extra
        ? "Also rejects " + target.extra + " other pending request(s) in this session."
        : clean(target.pattern)
      let closed = false
      let sending = false

      async function submit(value) {
        if (closed || sending) return
        const message = value.trim()
        if (!message) return toast("Enter feedback, or press Esc to cancel.")
        const now = currentRequest()
        if (!now || ["view", "sid", "id", "directory", "workspace", "queue"].some(k => now[k] !== target[k])) {
          dialog.clear()
          return toast("Pending requests changed. Nothing sent. Review the prompt and press F6 again.")
        }

        sending = true
        try {
          const result = await api.client.permission.reply({
            requestID: target.id,
            directory: target.directory,
            workspace: target.workspace,
            reply: "reject",
            message,
          }, { throwOnError: true })
          if (result?.error || result?.data === false) throw new Error("Unconfirmed reply")
          if (!closed) dialog.clear()
          toast("Rejected with feedback · " + label, "success")
        } catch {
          toast("Could not confirm rejection. Check the pending request before retrying.", "error")
        } finally {
          sending = false
        }
      }

      dialog.replace(() => api.ui.DialogPrompt({
        title: "Reject with feedback · " + label + (detail ? " · " + detail : ""),
        placeholder: "What should the agent do instead?",
        onConfirm: submit,
        onCancel: () => dialog.clear(),
      }), () => { closed = true })
    }

    const command = "permission.reject_with_feedback"
    api.keymap.registerLayer({
      mode: "base",
      commands: [{ name: command, title: "Reject with feedback", category: "Permission", run: open }],
      bindings: [{ key: "f6", cmd: command, desc: "Reject with feedback", group: "Permission" }],
    })
  },
}
