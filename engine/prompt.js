// How a typed line becomes the prompt the model sees.
//
// Seed v0.1 only continues text. From v0.2 the manifest carries a question
// template (prompting.question), because v0.2 was trained on question and
// answer pairs written as "Question: ...\nAnswer: ...". When the model has
// one and the text reads like a question, the text is wrapped in it and the
// answer stops at the first blank line. Anything else is continued as is.

export const QUESTION = /\?\s*$|^\s*(who|what|which|when|where|why|how|is|are|am|can|could|do|does|did|should|will|would|tell me|explain|give me|list|describe|name)\b/i;

const ANSWER_STOP = '\n\n';

export function canAnswer(manifest) {
  return typeof manifest?.prompting?.question === 'string';
}

// -> { prompt, stop, question }   stop is undefined when none applies.
export function shapePrompt(text, manifest) {
  const t = String(text ?? '');
  if (canAnswer(manifest) && QUESTION.test(t)) {
    return { prompt: manifest.prompting.question.replace('{text}', () => t.trim()), stop: ANSWER_STOP, question: true };
  }
  return { prompt: t, stop: undefined, question: false };
}

/** Arena's rule: true when `prompt` holds `word` as a whole word, in any case. */
export const usesWord = (prompt, word) => (prompt.match(/[A-Za-z]+/g) || []).some((w) => w.toLowerCase() === word.toLowerCase());
