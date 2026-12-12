export const C = {
  bg: '#0B1220',
  card: '#131C2E',
  cardHi: '#1A2540',
  line: '#24314F',
  text: '#E8EEF9',
  dim: '#8B9AB8',
  sun: '#FFB020',
  good: '#2BD889',
  warn: '#FFB020',
  bad: '#FF5A5F',
  info: '#4DA3FF',
  A: '#8B9AB8',
  B: '#FFB020',
};
export const statusColor = (health: number) => (health >= 80 ? C.good : health >= 55 ? C.warn : C.bad);
