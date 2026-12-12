import { readApi } from "./api";
import { $, area, btn, det, el, inp, pill, sel } from "./dom";
import { parseBeijingInputToUtc } from "./ops-format";
import { paginateChildren } from "./state";
import { G, type ActionProposal, type MindCommitment, type MindInboxItem, type MindOverview, type MindPerson } from "./types";
import { accessCell, accessEmpty, accessRun, bjTime, fail, show } from "./utils";

const PROPOSAL_ST: Record<ActionProposal["status"], readonly [string, "warn" | "ok" | "bad" | "neutral"]> = {
  pending: ["待审批", "warn"],
  approved: ["已批准", "ok"],
  rejected: ["已拒绝", "bad"],
  executed: ["已执行", "ok"],
  expired: ["已过期", "neutral"],
};

const INBOX_ST: Record<MindInboxItem["status"], readonly [string, "warn" | "ok" | "neutral"]> = {
  unread: ["未读", "warn"],
  acked: ["已确认", "ok"],
  dismissed: ["已忽略", "neutral"],
};

const COMMIT_ST: Record<MindCommitment["status"], readonly [string, "warn" | "ok" | "neutral"]> = {
  active: ["进行中", "warn"],
  done: ["已完成", "ok"],
  cancelled: ["已取消", "neutral"],
};

function renderOverview(data: MindOverview) {
  $("mind-stat-people").textContent = String(data.counts.people);
  $("mind-stat-memories").textContent = String(data.counts.memories);
  $("mind-stat-commitments").textContent = String(data.counts.commitmentsActive);
  $("mind-stat-inbox").textContent = String(data.counts.inboxUnread);
  $("mind-stat-proposals").textContent = String(data.counts.proposalsPending);
  inp("mind-self-name").value = data.self.name;
  area("mind-self-persona").value = data.self.persona;
  area("mind-self-boundaries").value = data.self.boundaries;
  inp("mind-self-style").value = data.self.style;
  area("mind-owner-summary").value = data.owner.summary;
  area("mind-owner-preferences").value = data.owner.preferences;
}

function resetPersonForm() {
  inp("mind-person-id").value = "";
  inp("mind-person-name").value = "";
  inp("mind-person-rel").value = "";
  sel("mind-person-channel").value = "";
  inp("mind-person-external-id").value = "";
  inp("mind-person-notes").value = "";
  btn("mind-person-save").textContent = "保存联系人";
  $("mind-person-cancel").hidden = true;
}

function editPerson(p: MindPerson) {
  inp("mind-person-id").value = p.id;
  inp("mind-person-name").value = p.displayName;
  inp("mind-person-rel").value = p.relationship || "";
  sel("mind-person-channel").value = "";
  inp("mind-person-external-id").value = "";
  inp("mind-person-notes").value = p.notes || "";
  btn("mind-person-save").textContent = "更新联系人";
  $("mind-person-cancel").hidden = false;
  det("mind-people-disclosure").open = true;
  inp("mind-person-name").focus();
}

function renderPeople(people: MindPerson[]) {
  const body = $("mind-people-list");
  body.replaceChildren();
  for (const p of people) {
    const ids = p.identities.length ? p.identities.map(i => `${i.channel}:${i.externalId}`).join("、") : "未绑定外部 ID";
    body.append(el("tr", {}, [
      accessCell(p.displayName),
      accessCell(p.relationship || "-"),
      el("td", { className: "mono small", text: ids }),
      accessCell(p.notes || "-"),
      el("td", {}, [el("button", { type: "button", className: "btn compact", text: "编辑", onclick: () => editPerson(p) })]),
    ]));
  }
  if (!people.length) accessEmpty("mind-people-list", 5, "暂无联系人记录");
  paginateChildren(body);
}

function renderCommitments(commitments: MindCommitment[]) {
  const body = $("mind-commitments-list");
  body.replaceChildren();
  for (const c of commitments) {
    const [label, tone] = COMMIT_ST[c.status] ?? [c.status, "neutral"];
    const act = el("td");
    if (c.status === "active") {
      act.append(el("div", { className: "row" }, [
        el("button", {
          type: "button", className: "btn compact", text: "完成",
          onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => {
            await readApi(G.anyRec, "POST", `/admin/mind/commitments/${encodeURIComponent(c.id)}/complete`, {});
            await loadMind();
            show("承诺已标记完成", "info");
          }),
        }),
        el("button", {
          type: "button", className: "btn compact danger", text: "取消",
          onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => {
            await readApi(G.anyRec, "POST", `/admin/mind/commitments/${encodeURIComponent(c.id)}/cancel`, {});
            await loadMind();
            show("承诺已取消", "info");
          }),
        }),
      ]));
    } else act.textContent = "-";
    body.append(el("tr", {}, [
      el("td", { className: "cell-text" }, [el("strong", { text: c.title }), c.detail ? el("div", { className: "muted small", text: c.detail }) : null]),
      el("td", {}, [pill(label, tone)]),
      el("td", { className: "mono small", text: c.dueAt ? bjTime(c.dueAt) : "-" }),
      act,
    ]));
  }
  if (!commitments.length) accessEmpty("mind-commitments-list", 4, "暂无承诺记录");
  paginateChildren(body);
}

export async function loadMind(): Promise<void> {
  const [overview, peopleRes, commitsRes] = await Promise.all([
    readApi(G.mindOverview, "GET", "/admin/mind/overview"),
    readApi(G.mindPeople, "GET", "/admin/mind/people"),
    readApi(G.mindCommitments, "GET", "/admin/mind/commitments"),
  ]);
  renderOverview(overview);
  renderPeople(peopleRes.people);
  renderCommitments(commitsRes.commitments);
}

export async function loadProposals(): Promise<void> {
  const status = sel("proposal-status").value;
  const q = status ? "?status=" + encodeURIComponent(status) : "";
  const data = await readApi(G.proposals, "GET", "/admin/proposals" + q);
  const body = $("proposals-list");
  body.replaceChildren();
  const pendingCount = data.proposals.filter(p => p.status === "pending").length;
  $("proposals-meta").textContent = pendingCount ? `待审批 ${pendingCount} 项` : `共 ${data.proposals.length} 项`;
  for (const p of data.proposals) {
    const [label, tone] = PROPOSAL_ST[p.status] ?? [p.status, "neutral"];
    const act = el("td");
    if (p.status === "pending") {
      act.append(el("div", { className: "row" }, [
        el("button", {
          type: "button", className: "btn compact primary", text: "批准",
          onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => {
            await readApi(G.anyRec, "POST", `/admin/proposals/${encodeURIComponent(p.id)}/approve`, {});
            await loadProposals();
            show("提案已批准", "info");
          }),
        }),
        el("button", {
          type: "button", className: "btn compact danger", text: "拒绝",
          onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => {
            await readApi(G.anyRec, "POST", `/admin/proposals/${encodeURIComponent(p.id)}/reject`, {});
            await loadProposals();
            show("提案已拒绝", "info");
          }),
        }),
      ]));
    } else act.textContent = "-";
    body.append(el("tr", {}, [
      el("td", { className: "mono small", text: `${bjTime(p.createdAt)}\n${p.sourceThread}` }),
      el("td", { className: "cell-text" }, [el("div", { className: "mono", text: p.action }), el("div", { className: "small muted", text: `Tier ${p.tier}` })]),
      el("td", { className: "cell-text" }, [
        el("div", { text: p.summary || "-" }),
        p.payloadJson ? el("pre", { className: "ops-json", text: p.payloadJson.slice(0, 300) }) : null,
        p.resultJson ? el("div", { className: "small muted", text: `结果：${p.resultJson.slice(0, 160)}` }) : null,
      ]),
      el("td", {}, [pill(label, tone)]),
      act,
    ]));
  }
  if (!data.proposals.length) accessEmpty("proposals-list", 5, "暂无高风险动作提案");
  paginateChildren(body);
}

export async function loadInbox(): Promise<void> {
  const data = await readApi(G.mindInbox, "GET", "/admin/mind/inbox");
  const body = $("external-inbox-list");
  body.replaceChildren();
  const unread = data.items.filter(i => i.status === "unread").length;
  $("inbox-meta").textContent = unread ? `未读 ${unread} 条` : `共 ${data.items.length} 条`;
  for (const item of data.items) {
    const [label, tone] = INBOX_ST[item.status] ?? [item.status, "neutral"];
    const act = el("td");
    if (item.status === "unread") {
      act.append(el("div", { className: "row" }, [
        el("button", {
          type: "button", className: "btn compact", text: "确认已读",
          onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => {
            await readApi(G.anyRec, "POST", `/admin/mind/inbox/${encodeURIComponent(item.id)}/ack`, {});
            await loadInbox();
            show("已确认收件箱消息", "info");
          }),
        }),
        el("button", {
          type: "button", className: "btn compact", text: "忽略",
          onclick: e => void accessRun(e.currentTarget as HTMLButtonElement, async () => {
            await readApi(G.anyRec, "POST", `/admin/mind/inbox/${encodeURIComponent(item.id)}/dismiss`, {});
            await loadInbox();
            show("已忽略该消息", "info");
          }),
        }),
      ]));
    } else act.textContent = "-";
    body.append(el("tr", {}, [
      el("td", { className: "mono small", text: `${bjTime(item.createdAt)} · ${item.channel}\n${item.sourceThread}` }),
      accessCell(item.senderLabel || item.senderId),
      el("td", { className: "cell-text" }, [el("strong", { text: item.summary || "（无摘要）" }), item.rawExcerpt ? el("div", { className: "small muted", text: item.rawExcerpt }) : null]),
      el("td", {}, [pill(label, tone)]),
      act,
    ]));
  }
  if (!data.items.length) accessEmpty("external-inbox-list", 5, "外部收件箱为空");
  paginateChildren(body);
}

let boundDoc: Document | undefined;
export function initMind() {
  if (boundDoc === document) return;
  boundDoc = document;
  $("proposals-reload").addEventListener("click", () => void accessRun(btn("proposals-reload"), loadProposals));
  $("proposal-status").addEventListener("change", () => void loadProposals().catch(fail));
  $("inbox-reload").addEventListener("click", () => void accessRun(btn("inbox-reload"), loadInbox));
  $("mind-reload").addEventListener("click", () => void accessRun(btn("mind-reload"), loadMind));
  $("mind-self-form").addEventListener("submit", e => {
    e.preventDefault();
    void accessRun(btn("mind-self-save"), async () => {
      await readApi(G.anyRec, "PUT", "/admin/mind/self", {
        name: inp("mind-self-name").value.trim(),
        persona: area("mind-self-persona").value,
        boundaries: area("mind-self-boundaries").value,
        style: inp("mind-self-style").value.trim(),
      });
      await loadMind();
      show("Joule 自我认知已保存", "info");
    });
  });
  $("mind-owner-form").addEventListener("submit", e => {
    e.preventDefault();
    void accessRun(btn("mind-owner-save"), async () => {
      await readApi(G.anyRec, "PUT", "/admin/mind/owner", {
        summary: area("mind-owner-summary").value,
        preferences: area("mind-owner-preferences").value,
      });
      await loadMind();
      show("主人画像已保存", "info");
    });
  });
  $("mind-person-cancel").addEventListener("click", resetPersonForm);
  $("mind-people-form").addEventListener("submit", e => {
    e.preventDefault();
    const displayName = inp("mind-person-name").value.trim();
    if (!displayName) return;
    const id = inp("mind-person-id").value.trim();
    const channel = sel("mind-person-channel").value as "" | "qq" | "email" | "github" | "web";
    const externalId = inp("mind-person-external-id").value.trim();
    const rel = inp("mind-person-rel").value.trim();
    const notes = inp("mind-person-notes").value.trim();
    void accessRun(btn("mind-person-save"), async () => {
      await readApi(G.anyRec, "POST", "/admin/mind/people", {
        ...(id ? { id } : {}),
        displayName,
        ...(id ? { relationship: rel, notes } : { ...(rel ? { relationship: rel } : {}), ...(notes ? { notes } : {}) }),
        ...(channel && externalId ? { channel, externalId } : {}),
      });
      resetPersonForm();
      await loadMind();
      show("联系人已保存", "info");
    });
  });
  $("mind-commitment-form").addEventListener("submit", e => {
    e.preventDefault();
    const title = inp("mind-commit-title").value.trim();
    if (!title) return;
    const dueRaw = inp("mind-commit-due").value.trim();
    let dueAt: number | null = null;
    if (dueRaw) {
      const parsed = parseBeijingInputToUtc(dueRaw);
      if (parsed === null) { show("到期时间格式无效", "error"); return; }
      dueAt = parsed;
    }
    void accessRun(btn("mind-commit-save"), async () => {
      await readApi(G.anyRec, "POST", "/admin/mind/commitments", {
        title,
        detail: inp("mind-commit-detail").value.trim() || undefined,
        dueAt,
      });
      inp("mind-commit-title").value = "";
      inp("mind-commit-detail").value = "";
      inp("mind-commit-due").value = "";
      await loadMind();
      show("承诺已创建", "info");
    });
  });
}
