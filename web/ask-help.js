// Helps people give Swornet text it can use. Example openings fill the box in
// one click. Text that reads like a question gets a plain note: v0.1 only
// continues text, so the note says so; a model that answers questions
// (its manifest has a question template) gets a note on how it will be asked.
// Nothing here leaves the page.

import { QUESTION, canAnswer } from '../engine/prompt.js';

const NOTE_CONTINUE = "That reads like a question. This version of Swornet can't answer questions: it only continues text, in the voice of the books it has read. Start a sentence instead, like the openings above.";
const NOTE_ANSWER = 'Asked as a question: Swornet is given "Question: your text / Answer:" and replies in a few sentences. It is very small and often wrong, so check anything that matters.';

let answers = canAnswer(window.seedState?.ready?.manifest);
const checks = [];

for (const box of document.querySelectorAll('[data-openers]')) {
  const input = document.getElementById(box.dataset.openers);
  const hint = document.querySelector(`[data-q-hint="${box.dataset.openers}"]`);
  if (!input) continue;
  const check = () => {
    if (!hint) return;
    hint.textContent = answers ? NOTE_ANSWER : NOTE_CONTINUE;
    hint.hidden = !QUESTION.test(input.value);
  };
  checks.push(check);
  box.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    input.value = b.textContent;
    input.focus();
    check();
  });
  input.addEventListener('input', check);
  check();
}

addEventListener('seed:ready', ({ detail }) => {
  answers = canAnswer(detail.manifest);
  for (const check of checks) check();
});
