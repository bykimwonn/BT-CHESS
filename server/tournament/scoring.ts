export function arenaPoints(result:'win'|'draw'|'loss', previousStreak:number): { points:number; nextStreak:number } {
  if(result==='win') return { points:previousStreak>=1?4:2, nextStreak:previousStreak+1 };
  return { points:result==='draw'?1:0, nextStreak:0 };
}
