const storage = () => require('../../my-robot/storage');

function hasScenario(taskId, store = storage()) {
  try { store.registry.getScenario(taskId); return true; }
  catch (error) { if (error.code === 'ROBOT_SCENARIO_UNKNOWN') return false; throw error; }
}

async function consumeSelection(taskId, previewId, runId, store = storage()) {
  const preview = await store.getPreview(previewId);
  const scenario = store.registry.getScenario(taskId);
  if (preview.scenarioId !== scenario.id || preview.taskId !== taskId) {
    throw Object.assign(new Error('所选名单与当前任务场景不一致，请重新预览。'), { status: 409 });
  }
  return store.consumePreview(previewId, runId);
}

async function finishProgress(run, store) {
  if (!run.robotProgressExpected) return;
  try {
    const activeStore = store || storage();
    await activeStore.finishRun(run.runId, {
      status: run.status === 'success' ? 'completed' : run.status === 'stopped' ? 'stopped' : 'interrupted',
      reason: run.status === 'success' ? '' : run.status === 'stopped' ? '任务进程已停止' : '任务进程异常退出；提交阶段记录须核对',
    });
  } catch (error) {
    // A worker can fail before opening its progress session. Do not invent a run.
    if (error.code === 'ROBOT_RUN_NOT_FOUND') return;
    run.progressPersistenceError = '任务结束状态未能同步到 MySQL，请检查数据库连接后核对进度。';
  }
}

module.exports = { hasScenario, consumeSelection, finishProgress };
