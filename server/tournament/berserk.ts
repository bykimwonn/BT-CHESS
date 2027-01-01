export type BerserkWinner = 'white'|'black'|'draw';
export interface BerserkTransfer { from: 'white'|'black'; to: 'white'|'black'; cents: number }

/** Deterministic additional transfer only; normal stake settlement is separate. */
export function berserkTransfer(whiteActivated:boolean,blackActivated:boolean,result:BerserkWinner):BerserkTransfer|null {
  if(!whiteActivated&&!blackActivated) return null;
  if(whiteActivated&&blackActivated) {
    if(result==='draw') return null;
    const winner=result;
    return {from:winner==='white'?'black':'white',to:winner,cents:30};
  }
  const berserker=whiteActivated?'white':'black';
  const opponent=berserker==='white'?'black':'white';
  if(result===berserker) return {from:opponent,to:berserker,cents:30};
  if(result==='draw') return {from:opponent,to:berserker,cents:5};
  return {from:berserker,to:result,cents:10};
}

export const BERSERK_MAX_EXPOSURE_CENTS=30;
