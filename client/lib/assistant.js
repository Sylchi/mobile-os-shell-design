export function buildAnswer(question) {
  const q = String(question || '').trim();
  return {
    title: 'Local assistant unavailable',
    body: q
      ? `Could not read live local state for “${q}”. Check /api/assistant and local storage availability.`
      : 'Could not read live local state. Check /api/assistant and local storage availability.',
    bullets: ['No canned answers', 'Use the local /api/assistant store for real data'],
    sources: [{ label: 'Assistant', detail: 'local fallback' }],
  };
}
