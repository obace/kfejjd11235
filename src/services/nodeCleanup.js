const db = require("./database");
const agentWs = require("./agent-ws");
const logger = require("./logger");

const DEFAULT_CHUNK_SIZE = 2000;
const DEFAULT_CHUNK_DELAY_MS = 40;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 判断节点是否为管理面板中显示「未知」状态的失效节点
 */
function isDeadUnknownNode(node) {
  if (!node || node.is_active) return false;
  const remark = String(node.remark || "");
  if (remark.includes("被墙") || remark.includes("离线") || remark.includes("部署中")) {
    return false;
  }
  return true;
}

function createNodeCleanupService(deps = {}) {
  const dbRef = deps.db || db;
  const agentWsRef = deps.agentWs || agentWs;
  const loggerRef = deps.logger || logger;
  const getHealth = deps.getHealth || (() => require("./health"));
  const chunkSize = Number.isInteger(deps.chunkSize) && deps.chunkSize > 0 ? deps.chunkSize : DEFAULT_CHUNK_SIZE;
  const chunkDelayMs = Number.isInteger(deps.chunkDelayMs) && deps.chunkDelayMs >= 0 ? deps.chunkDelayMs : DEFAULT_CHUNK_DELAY_MS;

  let state = {
    running: false,
    startedAt: null,
    finishedAt: null,
    totalNodes: 0,
    processedNodes: 0,
    deletedNodes: 0,
    deletedIds: [],
    currentNodeName: "",
    deletedTraffic: 0,
    deletedMetrics: 0,
    clearedAbuse: 0,
    deletedUuids: 0,
    error: null,
  };

  let activePromise = null;

  function getStatus() {
    return {
      ...state,
      deletedIds: state.deletedIds.slice(),
    };
  }

  async function runChunkLoop(nodeId, stmt, countKey) {
    while (true) {
      const fresh = dbRef.getNodeById(nodeId);
      if (!fresh || !isDeadUnknownNode(fresh)) return false;
      const res = stmt.run(nodeId, chunkSize);
      state[countKey] += res.changes || 0;
      if (!res.changes || res.changes < chunkSize) return true;
      if (chunkDelayMs > 0) await sleep(chunkDelayMs);
    }
  }

  async function runCleanup(deadNodes, { userId = null, clientIp = "" } = {}) {
    try {
      const rawDb = dbRef.getDb();
      const delTrafficStmt = rawDb.prepare("DELETE FROM traffic WHERE id IN (SELECT id FROM traffic WHERE node_id = ? LIMIT ?)");
      const delMetricsStmt = rawDb.prepare("DELETE FROM node_metrics WHERE id IN (SELECT id FROM node_metrics WHERE node_id = ? LIMIT ?)");
      const updAbuseStmt = rawDb.prepare("UPDATE abuse_log SET node_id = NULL WHERE id IN (SELECT id FROM abuse_log WHERE node_id = ? LIMIT ?)");

      for (let i = 0; i < deadNodes.length; i++) {
        const node = deadNodes[i];
        state.currentNodeName = node.name || `#${node.id}`;

        try {
          if (agentWsRef.isAgentOnline && agentWsRef.isAgentOnline(node.id)) {
            const stopServiceCmd = node.protocol === "hy2" ? "systemctl stop hysteria-server" : "systemctl stop xray";
            agentWsRef.sendCommand(node.id, { type: "exec", command: stopServiceCmd }).catch((err) => {
              loggerRef.warn?.(`[批量清理] Agent 停止服务失败 (${node.name}): ${err.message}`);
            });
          }

          const stillDead =
            (await runChunkLoop(node.id, delTrafficStmt, "deletedTraffic")) &&
            (await runChunkLoop(node.id, delMetricsStmt, "deletedMetrics")) &&
            (await runChunkLoop(node.id, updAbuseStmt, "clearedAbuse"));

          if (stillDead) {
            const tx = rawDb.transaction(() => {
              const fresh = dbRef.getNodeById(node.id);
              if (!fresh || !isDeadUnknownNode(fresh)) return null;
              const uuids = rawDb.prepare("DELETE FROM user_node_uuid WHERE node_id = ?").run(node.id).changes || 0;
              rawDb.prepare("DELETE FROM ops_diagnosis WHERE node_id = ?").run(node.id);
              try { rawDb.prepare("DELETE FROM node_access_whitelist WHERE node_id = ?").run(node.id); } catch (_) {}
              const extraTraffic = delTrafficStmt.run(node.id, chunkSize).changes || 0;
              const extraMetrics = delMetricsStmt.run(node.id, chunkSize).changes || 0;
              const extraAbuse = updAbuseStmt.run(node.id, chunkSize).changes || 0;
              const removed = rawDb.prepare("DELETE FROM nodes WHERE id = ?").run(node.id).changes || 0;
              return removed > 0 ? { fresh, uuids, extraTraffic, extraMetrics, extraAbuse } : null;
            });

            const deleted = tx();
            if (deleted) {
              try { getHealth().cleanupNodeState(node.id); } catch (_) {}
              if (typeof dbRef.addAuditLog === "function") {
                dbRef.addAuditLog(userId, "node_delete", `一键删除失效节点: ${deleted.fresh.name}`, clientIp);
              }
              state.deletedTraffic += deleted.extraTraffic;
              state.deletedMetrics += deleted.extraMetrics;
              state.clearedAbuse += deleted.extraAbuse;
              state.deletedNodes += 1;
              state.deletedUuids += deleted.uuids;
              state.deletedIds.push(node.id);
            }
          }
        } catch (err) {
          loggerRef.error?.({ err, nodeId: node.id }, "[批量清理] 删除失效节点异常");
          state.error = err.message || "删除节点异常";
        }

        state.processedNodes += 1;
        if ((i + 1) % 5 === 0) {
          try { rawDb.pragma("wal_checkpoint(PASSIVE)"); } catch (_) {}
        }
        if (chunkDelayMs > 0) await sleep(chunkDelayMs);
      }

      try { rawDb.pragma("wal_checkpoint(PASSIVE)"); } catch (_) {}
      loggerRef.info?.({
        deletedNodes: state.deletedNodes,
        totalNodes: state.totalNodes,
        deletedTraffic: state.deletedTraffic,
        deletedMetrics: state.deletedMetrics,
        clearedAbuse: state.clearedAbuse,
      }, "[批量清理] 后台静默清理失效节点完成");
    } catch (err) {
      loggerRef.error?.({ err }, "[批量清理] 任务执行异常");
      state.error = err.message || "清理任务异常";
    } finally {
      state.running = false;
      state.finishedAt = new Date().toISOString();
      state.currentNodeName = "";
      activePromise = null;
    }
  }

  function startCleanup({ userId = null, clientIp = "" } = {}) {
    if (state.running) {
      return {
        ok: true,
        started: false,
        alreadyRunning: true,
        count: state.totalNodes,
        status: getStatus(),
      };
    }

    const deadNodes = (dbRef.getAllNodes() || []).filter(isDeadUnknownNode);
    if (deadNodes.length === 0) {
      return {
        ok: true,
        started: false,
        alreadyRunning: false,
        count: 0,
        message: "当前没有未知状态的失效节点",
        status: getStatus(),
      };
    }

    state = {
      running: true,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      totalNodes: deadNodes.length,
      processedNodes: 0,
      deletedNodes: 0,
      deletedIds: [],
      currentNodeName: deadNodes[0].name || `#${deadNodes[0].id}`,
      deletedTraffic: 0,
      deletedMetrics: 0,
      clearedAbuse: 0,
      deletedUuids: 0,
      error: null,
    };

    activePromise = new Promise((resolve) => {
      setImmediate(() => {
        runCleanup(deadNodes, { userId, clientIp }).finally(resolve);
      });
    });

    return {
      ok: true,
      started: true,
      alreadyRunning: false,
      count: deadNodes.length,
      status: getStatus(),
    };
  }

  function waitForIdle() {
    return activePromise || Promise.resolve();
  }

  return {
    isDeadUnknownNode,
    getStatus,
    startCleanup,
    waitForIdle,
  };
}

const defaultService = createNodeCleanupService();

module.exports = {
  ...defaultService,
  isDeadUnknownNode,
  createNodeCleanupService,
};
