/** 合并写入唤醒时间戳，只在尚未设置或新时间更早时提前闹钟，避免后发调度覆盖更急的唤醒。 */
export async function wakeBy(storage: DurableObjectStorage, at: number): Promise<void> {
  const current = await storage.getAlarm();
  if (current === null || current > at) await storage.setAlarm(at);
}
