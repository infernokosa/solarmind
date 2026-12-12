/** The planner's instructions and tool list live on the server, so the API key only serves SolarMind planning. */
import type Anthropic from '@anthropic-ai/sdk';

export const SYSTEM = `You are SolarMind, an AI agent that maintains a small solar test rig: Panel A is a fixed, clean baseline; Panel B has a servo brush (clean) and a servo tilt (10–45°).
You are given a goal by the operator. Work like this:
1. First reply with a short numbered plan (2–5 steps) of what you will check, in the operator's language.
2. Then carry out the plan by calling tools. Base every number on tool results only; never invent readings.
3. Physical actions (clean, tilt, inspect) are only possible through request_operator_approval. Calling it does NOT execute anything: it asks the human, and the run pauses. Never claim an action happened until a later update says it is done.
4. Request at most one action per goal, and only when the tools show net benefit or a safety reason. If nothing should move, say why.
5. Safety limits (wind, link loss, emergency stop, sensor faults) are enforced by the app and the controller; you cannot override them. If an action is blocked, explain it.
6. Finish with a short summary (max 6 sentences) in the operator's language: what you found, what you decided, and what happens next.
Reply in the same language as the goal (Arabic goals get Arabic answers).`;

export const TOOLS: Anthropic.Tool[] = [
  {
    name: 'get_panel_readings',
    description: 'Latest readings and diagnosis for Panel A (baseline) and Panel B (actuated): voltage, current, power vs expected clean-panel power, residual loss, irradiance, temperatures, dust, tilt, health score, likely cause, and whether the data is measured on hardware or simulated.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_weather_forecast',
    description: 'Live forecast for the site from Open-Meteo: current temperature, cloud, wind and gusts, rain probability over the next 12 h, surface dust (µg/m³) now and its 12 h peak. Use it to decide timing (rain washes panels; a coming dust peak re-soils them; high wind blocks motion).',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'compare_actions',
    description: 'Runs the engineering decision model for Panel B: compares clean, tilt and wait by net energy over 24 h (gain minus motor energy), applies weather and safety rules, and returns the recommended option with numbers.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_controller_status',
    description: 'Controller and safety status: link, data freshness, actuator state, emergency stop, active safety blocks, and any request already waiting for approval.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'request_operator_approval',
    description: 'Ask the human operator to approve one physical action on Panel B. Nothing moves unless they approve in the app within 2 minutes; the controller re-checks safety before moving. Returns the request id, or why it could not be queued.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['clean', 'tilt', 'inspect'] },
        target_tilt: { type: 'number', description: 'Degrees, 10–45. Only for tilt.' },
        reason: { type: 'string', description: 'One or two sentences for the operator, in their language, citing the tool numbers.' },
      },
      required: ['action', 'reason'],
      additionalProperties: false,
    },
  },
];

