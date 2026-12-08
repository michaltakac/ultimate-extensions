import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planName } from '../anthropic.ts'

/** The Plans row was fixed at "Claude Pro" on a Max 20x login; the name now comes from the login's plan fields. */
test('names the plan from subscriptionType and rateLimitTier', () => {
  assert.equal(planName('max', 'default_claude_max_20x'), 'Claude Max 20x')
  assert.equal(planName('max', 'default_claude_max_5x'), 'Claude Max 5x')
  assert.equal(planName('max', undefined), 'Claude Max')
  assert.equal(planName('pro', 'default_claude_pro'), 'Claude Pro')
  assert.equal(planName('team', null), 'Claude Team')
  assert.equal(planName(undefined, undefined), 'Claude')
  assert.equal(planName('something_new', 'x'), 'Claude')
})
