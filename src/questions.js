'use strict';
/**
 * AI Literacy Meter question bank.
 *
 * The 20 questions come from the training programme brief. Each one is mapped
 * to one of the five AI literacy dimensions recommended in the Research Blueprint
 * (Liu, Zhang & Wei 2025; Ma & Tang 2026; DigComp 3.0; UNESCO 2024 frameworks).
 * Every question carries 5 points, so the maximum score is 100.
 */

const DIMENSIONS = [
  {
    key: 'fundamentals',
    name: 'AI Fundamentals & Understanding',
    short: 'Fundamentals',
    icon: '🧠',
    color: '#22d3ee',
    description: 'Knowing the AI tool landscape and core concepts such as prompts and tokens.',
    tip: 'Learn how large language models work: what tokens are, why context windows matter, and why models can hallucinate. Try at least three different assistants (e.g. ChatGPT, Claude, Gemini) on the same task and compare.',
  },
  {
    key: 'prompting',
    name: 'Prompt Engineering & Interaction',
    short: 'Prompting',
    icon: '✍️',
    color: '#a78bfa',
    description: 'Writing clear prompts, meta prompting, grounding AI in your own files and connecting apps.',
    tip: 'Use a structure such as Role + Task + Context + Format + Constraints. Practise meta prompting (ask the AI to write or improve your prompt), upload your own PDFs to NotebookLM or Claude Projects, and explore connectors / automations.',
  },
  {
    key: 'applications',
    name: 'AI Tools & Practical Applications',
    short: 'Applications',
    icon: '🛠️',
    color: '#34d399',
    description: 'Using AI for presentations, data analysis, dashboards, explainer videos and infographics.',
    tip: 'Pick one real work task each week and do it with AI: a slide deck (Gamma, Copilot), a data analysis (ChatGPT Data Analysis, Claude), a dashboard, a short explainer video, or report infographics.',
  },
  {
    key: 'critical',
    name: 'Critical Thinking & Output Evaluation',
    short: 'Critical Thinking',
    icon: '🔍',
    color: '#fbbf24',
    description: 'Using research tools, checking references and staying current with verified information.',
    tip: 'Never accept AI output blindly. Use tools that cite sources (Perplexity, Gemini Deep Research, ChatGPT search), open the reference links, cross-check facts, and build a daily AI-assisted news brief from trusted sources.',
  },
  {
    key: 'ethics',
    name: 'Responsible & Ethical AI',
    short: 'Responsible AI',
    icon: '🛡️',
    color: '#f472b6',
    description: 'Data privacy, protecting confidential files, human oversight (HITL) and personal-data settings.',
    tip: 'Do not upload confidential or patient/customer data to public AI tools. Learn the privacy and memory/personalisation settings of each tool, turn off training on your data where possible, and keep a Human-in-the-Loop for every important decision.',
  },
];

const AI_TOOLS = [
  { value: 'chatgpt', label: 'ChatGPT' },
  { value: 'claude', label: 'Claude' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'copilot', label: 'Copilot' },
  { value: 'grok', label: 'Grok' },
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'perplexity', label: 'Perplexity' },
  { value: 'notebooklm', label: 'NotebookLM' },
  { value: 'other', label: 'Else (other tools)' },
];

/**
 * type:
 *  - multi:     checkbox list (Q1)
 *  - yesno:     Yes / No
 *  - yesnoText: Yes / No, and when Yes the participant names the AI tools used
 */
const QUESTIONS = [
  { id: 'q1', n: 1, type: 'multi', dimension: 'fundamentals', text: 'Which types of AI tools are you using?', hint: 'Select all that apply.', options: AI_TOOLS },
  { id: 'q2', n: 2, type: 'yesno', dimension: 'fundamentals', text: 'Do you know what a Prompt is?' },
  { id: 'q3', n: 3, type: 'yesno', dimension: 'prompting', text: 'Do you know how to write the best (effective) prompt?' },
  { id: 'q4', n: 4, type: 'yesno', dimension: 'prompting', text: 'Do you know the Meta Prompting technique?' },
  { id: 'q5', n: 5, type: 'yesnoText', dimension: 'applications', text: 'Have you created presentation slides using AI tools?', textLabel: 'Which AI tools did you use for slides?', placeholder: 'e.g. Gamma, Copilot, Canva AI' },
  { id: 'q6', n: 6, type: 'yesnoText', dimension: 'critical', text: 'Have you used AI tools for research?', textLabel: 'Which AI research tools did you use?', placeholder: 'e.g. Perplexity, Gemini Deep Research, Consensus' },
  { id: 'q7', n: 7, type: 'yesno', dimension: 'applications', text: 'Have you done data analysis using AI tools?' },
  { id: 'q8', n: 8, type: 'yesno', dimension: 'applications', text: 'Have you created a data dashboard / report using AI tools?' },
  { id: 'q9', n: 9, type: 'yesno', dimension: 'applications', text: 'Have you generated an explainer video using AI tools?' },
  { id: 'q10', n: 10, type: 'yesno', dimension: 'ethics', text: 'Do you know how to use AI with data-protected (confidential) files?' },
  { id: 'q11', n: 11, type: 'yesno', dimension: 'ethics', text: 'Do you know how to apply Ethical AI & Data Privacy practices?' },
  { id: 'q12', n: 12, type: 'yesno', dimension: 'fundamentals', text: 'Do you know what a Token is (in AI)?' },
  { id: 'q13', n: 13, type: 'yesno', dimension: 'fundamentals', text: 'Do you know how to optimise token usage?' },
  { id: 'q14', n: 14, type: 'yesno', dimension: 'applications', text: 'Do you add infographics (relevant images) generated with AI during report writing?' },
  { id: 'q15', n: 15, type: 'yesno', dimension: 'critical', text: 'Do you know which AI tools show reference links so you can verify information?' },
  { id: 'q16', n: 16, type: 'yesno', dimension: 'ethics', text: 'Do you know HITL (Human-in-the-Loop)?' },
  { id: 'q17', n: 17, type: 'yesno', dimension: 'critical', text: 'Do you create daily updated innovation news of the current world by using AI?' },
  { id: 'q18', n: 18, type: 'yesno', dimension: 'prompting', text: 'Do you know which AI tools let you chat with your own PDFs?' },
  { id: 'q19', n: 19, type: 'yesno', dimension: 'ethics', text: 'Do you know how to set / check personalisation (personal information) settings in AI tools?' },
  { id: 'q20', n: 20, type: 'yesno', dimension: 'prompting', text: 'Do you know how to connect external applications to AI tools for automation?' },
];

const POINTS_PER_QUESTION = 5;

const LEVELS = [
  { min: 0, max: 20, key: 'curious', name: 'AI Curious', emoji: '🌱', color: '#94a3b8', blurb: 'You are at the start of your AI journey. Great news: you have the most to gain from this training!' },
  { min: 21, max: 40, key: 'explorer', name: 'AI Explorer', emoji: '🧭', color: '#38bdf8', blurb: 'You have started exploring AI. Building solid prompting and tool skills will move you up fast.' },
  { min: 41, max: 60, key: 'practitioner', name: 'AI Practitioner', emoji: '⚙️', color: '#34d399', blurb: 'You use AI in practice. Now deepen your skills in advanced techniques, verification and responsible use.' },
  { min: 61, max: 80, key: 'power', name: 'AI Power User', emoji: '🚀', color: '#a78bfa', blurb: 'You are a confident AI user. Focus on automation, advanced workflows and helping others adopt AI.' },
  { min: 81, max: 100, key: 'champion', name: 'AI Champion', emoji: '🏆', color: '#fbbf24', blurb: 'Outstanding! You are an AI Champion - ready to lead AI adoption in your organisation.' },
];

function levelFor(score) {
  const s = Math.max(0, Math.min(100, Math.round(score)));
  return LEVELS.find((l) => s >= l.min && s <= l.max) || LEVELS[0];
}

module.exports = { DIMENSIONS, QUESTIONS, AI_TOOLS, LEVELS, POINTS_PER_QUESTION, levelFor };
