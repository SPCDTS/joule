import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewContract } from './review-contract.mjs';

const S = { type: 'object', properties: { description: {type:'number'}, title: {type:'string'} },
  required: ['description'], enum: [{title:'data'}], default: {description:'data'}, const: {title:'literal'} };
const original = {name:'android_fixture', inputSchema:S, outputSchema:S};
test('only descriptions at known schema and MCP annotation positions are presentation', () => {
  for (const key of ['properties','patternProperties','$defs','definitions','dependentSchemas','dependencies']) {
    const bare = { [key]: {description: {type:'array',items:{type:'string'}}, title:['required']} };
    const edit = structuredClone(bare);
    edit[key].description.title = 'display';
    edit[key].description.items.description = 'display';
    const make = s => ({...original, inputSchema:s, outputSchema:s});
    assert.deepEqual(reviewContract(make(bare)), reviewContract({...make(edit),title:'label',annotations:{title:'label'}}));
    delete edit[key].description;
    assert.notDeepEqual(reviewContract(make(bare)),reviewContract(make(edit)));
  }
  for (const key of ['items','allOf','anyOf','oneOf','prefixItems']) {
    const make = node => reviewContract({...original,inputSchema:{[key]:[node]}});
    assert.deepEqual(make(S), make({...S,$comment:'editor note'}));
    assert.notDeepEqual(make(S),make({...S,required:[]}));
  }
});
test('input and output constraints, data, unknown keywords, dialect and permissions are pinned', () => {
  for (const key of ['inputSchema','outputSchema']) for (const change of [
    {properties:{title:{type:'string'}}}, {properties:{...S.properties,title:{type:'integer'}}},
    {required:['title']}, {enum:[{title:'other'}]}, {default:{description:'other'}}, {const:{title:'changed'}},
    {$schema:'new dialect'}, {additionalProperties:false}, {description:{danger:true}}, {examples:[{title:'different'}]},
    {x:{description:'extension data'}}, {dependentRequired:{title:['description']}}
  ]) assert.notDeepEqual(reviewContract(original), reviewContract({...original,[key]:{...S,...change}}));
  for (const change of [{name:'android_other'},{annotations:{readOnlyHint:false}},{annotations:{destructiveHint:true}},
    {annotations:{custom:{title:'flag'}}},{execution:{taskSupport:'required'}},{_meta:{description:'capability'}},
    {capabilities:{title:'privileged'}},{title:{unexpected:true}}])
    assert.notDeepEqual(reviewContract(original), reviewContract({...original,...change}));
});
