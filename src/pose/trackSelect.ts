export interface TrackCandidate {
  hip: { x: number; y: number };
  torso: number;
  colorSim: number;
  joints: number;
  score: number;
}

export const TRACK = {
  COLOR_WEIGHT: 3,
  JOINT_WEIGHT: 1,
  SCORE_WEIGHT: 0.5,
  NONE_COST: 1.3,
  MOVE_PER_FRAME: 0.35,
  MOVE_BASE: 0.3,
  MOVE_WEIGHT: 0.4,
  MOVE_MAX: 4,
  SIZE_WEIGHT: 2,
  MAX_GAP: 20,
};

/**
 * 各コマの候補リストから、動的計画法で本人の1本の軌跡を選ぶ。
 * 1コマを30fpsとした値のため、15fpsでは g を2倍にして移動量・サイズ変化を計算する。
 * 返り値の -1 は「見えない」を意味する。
 */
export function selectTrack(
  cands: TrackCandidate[][],
  fps: 15 | 30 = 30
): number[] {
  const T = TRACK;
  const n = cands.length;
  const gScale = fps === 15 ? 2 : 1;
  const cost = cands.map((c) => c.map(() => Infinity));
  const from = cands.map((c) => c.map(() => [-1, -1] as [number, number]));

  for (let i = 0; i < n; i++) {
    for (let a = 0; a < cands[i].length; a++) {
      const c = cands[i][a];
      const unary =
        T.COLOR_WEIGHT * (1 - c.colorSim) +
        T.JOINT_WEIGHT * (1 - c.joints / 8) +
        T.SCORE_WEIGHT * (1 - c.score);
      let best = i * T.NONE_COST;
      let prev: [number, number] = [-1, -1];

      for (let g = 1; g <= Math.min(T.MAX_GAP, i); g++) {
        const gEff = g * gScale;
        for (let b = 0; b < cands[i - g].length; b++) {
          const p = cands[i - g][b];
          const d =
            Math.hypot(c.hip.x - p.hip.x, c.hip.y - p.hip.y) /
            ((c.torso + p.torso) / 2);
          const move = Math.min(
            T.MOVE_MAX,
            T.MOVE_WEIGHT * (d / (T.MOVE_BASE + T.MOVE_PER_FRAME * gEff)) ** 2
          );
          const size =
            (T.SIZE_WEIGHT * Math.abs(Math.log(c.torso / p.torso))) /
            Math.sqrt(gEff);
          const v = cost[i - g][b] + (g - 1) * T.NONE_COST + move + size;
          if (v < best) {
            best = v;
            prev = [i - g, b];
          }
        }
      }
      cost[i][a] = best + unary;
      from[i][a] = prev;
    }
  }

  let bi = -1;
  let ba = -1;
  let bv = n * T.NONE_COST;
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < cands[i].length; a++) {
      const v = cost[i][a] + (n - 1 - i) * T.NONE_COST;
      if (v < bv) {
        bv = v;
        bi = i;
        ba = a;
      }
    }
  }

  const out = new Array<number>(n).fill(-1);
  while (bi >= 0) {
    out[bi] = ba;
    [bi, ba] = from[bi][ba];
  }
  return out;
}
