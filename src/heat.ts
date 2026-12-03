/**
 * 热力等级：0 = 没有记录，1–4 按当天条数递增。
 * 侧栏热力图与日历月视图共用同一把尺子，同一天在两处显示同一个色阶。
 */
export function heatLevel(count: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0) return 0;
  if (count < 2) return 1;
  if (count < 4) return 2;
  if (count < 7) return 3;
  return 4;
}
