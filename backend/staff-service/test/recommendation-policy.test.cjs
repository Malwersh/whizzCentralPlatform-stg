const test = require('node:test');
const assert = require('node:assert/strict');
const { route, validate } = require('../recommendation-policy');
const { GetCommand } = require('@aws-sdk/lib-dynamodb');

const roles = ['promotions_manager','promotions_approver'];
const actor = {employeeId:'employee', scope:{allRegions:true}, status:'ACTIVE', roles};
const draft = {enabled: true, branches:['branch'], sections:['value'], maxValueIqd:6000, weights:[30,25,15,15,10,5]};
const path = '/staff/home-layout/recommendations';

test('recommendation policy validates numeric bounds, known sources and distinct branch scopes', () => {
  assert.deepEqual(validate(draft), draft);
  for (const change of [{sections:['favorite']}, {branches:['branch','branch']}, {weights:[30,25,15,15,10,4]}, {maxValueIqd:0}]) {
    assert.throws(() => validate({...draft,...change}));
  }
});

test('save, publish, optimistic conflict, emergency stop and restore preserve independent revision', async () => {
  let saved;
  const ctx = {
    table:'Staff',
    guard:() => ({ConditionCheck:{}}),
    audit:() => ({Put:{}}),
    db:{send:async cmd => {
      if (cmd instanceof GetCommand) return {Item:saved};
      assert.equal(cmd.input.TransactItems.length,3);
      saved = cmd.input.TransactItems[1].Put.Item;
      return {};
    }},
  };
  await route(ctx,actor,'POST',path+'/draft',{baseVersion:0,draft});
  assert.equal(saved.published, undefined);
  await route(ctx,actor,'POST',path+'/publish',{baseVersion:1});
  assert.equal(saved.published.revision,2);
  assert.equal(saved.published.policy.enabled,true);
  await assert.rejects(route(ctx,actor,'POST',path+'/stop',{baseVersion:1}),{status:409});
  await route(ctx,actor,'POST',path+'/stop',{baseVersion:2});
  assert.equal(saved.published.policy.enabled,false);
  await route(ctx,actor,'POST',path+'/restore',{baseVersion:3,revision:2});
  assert.equal(saved.published.policy.enabled,true);
  assert.equal(saved.published.revision,4);
  await assert.rejects(route(ctx,{...actor,scope:{allRegions:false}},'GET',path,{}),{status:403});
});
