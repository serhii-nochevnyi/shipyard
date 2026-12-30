'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../../plugins/delivery-pipeline/scripts/code-review-core.cjs');
const fixture = name => fs.readFileSync(path.join(__dirname, '../fixtures/code-review', name), 'utf8');
const read = name => file => file === 'source.js' ? fixture(name) : null;
const raw = () => JSON.parse(fixture('review.json'));
const review = (result = raw(), options = {}) => core.normalizeResult(result, { round: 1, scope: 'full', priorFindings: [], readSource: read('source.js'), ...options });
const code = expected => error => error.code === expected;
const carry = (findings, diff = '', source = 'source.js', disagreements = {}) => core.carryPriorFindings({ priorFindings: findings, deltaDiff: diff, readSource: read(source), disagreements });

test('tracer drops INFO, keeps WARNING and evidenced BLOCKER, and rejects false passes', () => {
  const result = review();
  assert.equal(result.verdict, 'needs-fix');
  assert.equal(result.blocking_count, 1);
  assert.equal(result.info_dropped, 1);
  assert.equal(result.findings.length, 2);
  assert.equal(result.findings[0].citation, 'resolved');
  assert.equal(result.findings[0].rule, 'unlabelled');
  assert.deepEqual(result.findings[0].fix_ticket, raw().findings[0].fix_ticket);
  const missing = raw(); delete missing.findings[0].failure_scenario;
  assert.equal(review(missing).demoted_for_evidence, 1);
  assert.equal(review(missing).verdict, 'pass');
  assert.throws(() => review({ ...raw(), verdict: 'pass' }), code('JUDGMENT_OUTCOME_MISMATCH'));
  const incomplete = { ...raw(), review_completeness: 'incomplete', limitations: ['unread file'] };
  assert.equal(review(incomplete).verdict, 'incomplete');
  assert.throws(() => review({ ...incomplete, verdict: 'pass' }), code('JUDGMENT_OUTCOME_MISMATCH'));
  for (const changes of [{ findings: Array(129).fill(raw().findings[0]) }, { limitations: Array(129).fill('x') }, { unresolved_sources: ['x'.repeat(1025)] }])
    assert.throws(() => review({ ...raw(), ...changes }));
  for (const field of ['id', 'severity', 'summary']) {
    const value = raw(); delete value.findings[0][field]; assert.throws(() => review(value));
  }
});

test('host identity survives line shifts, labels, whitespace and severity; statements differ', () => {
  const first = review().findings[0];
  const shifted = carry([first], fixture('shift-u50.diff'), 'shift.js');
  assert.equal(shifted[0].line, 112); assert.equal(shifted[0].delta_touch, false);
  assert.equal(shifted[0].identity, first.identity);
  const result = review({ ...raw(), dispositions: [{ref:'P-01',disposition:'unresolved',justification:'Still present'}], findings: [{ ...raw().findings[0], id: 'WR-77', severity: 'WR', line: 112, rule: 'other-label', summary: 'Other prose' }] }, { priorFindings: shifted, readSource: read('shift.js') });
  assert.equal(result.findings[0].classification, 'prior');
  assert.equal(result.findings[0].ref, 'P-01');
  assert.equal(core.lineIdentity({ path: './source.js', lineText: '\t const\u00a0 value100 = 100; ', ordinal: 1 }), first.identity);
  assert.notEqual(core.lineIdentity({ path: 'source.js', lineText: 'const other100 = 100;', ordinal: 1 }), first.identity);
  assert.equal(core.normalizeSourceLine(' e\u0301\t \u00a0x\r'), 'é x');
});

test('identical source lines have ordinals and are reread when a twin is inserted above', () => {
  const base = { ...raw(), findings: [2,4,6].map((line,i) => ({ id: 'WR-'+i, severity: 'WARNING', summary: 'Repeated return', path: 'source.js', line })) };
  const first = review(base, { readSource: read('twins.js') });
  assert.deepEqual(first.findings.map(f => f.occurrence), [1,2,3]);
  assert.equal(new Set(first.findings.map(f => f.identity)).size, 3);
  const prior = carry(first.findings, fixture('twins.diff'), 'twins-added.js');
  assert.deepEqual(prior.map(f => f.occurrence), [2,3,4]);
  const second = review({ ...base, findings: base.findings.map(f => ({ ...f, line: f.line+1 })) }, { priorFindings: prior, readSource: read('twins-added.js') });
  assert.deepEqual(second.findings.map(f => f.ref), ['P-01','P-02','P-03']);
  assert.equal(second.findings.length, 3);
});

test('missing and unmatched citations are retained as new, never suppressible', () => {
  const bad = [ { path: '/abs' }, { path: '../escape' }, { path: 'a\\b' }, { path: 'a\u0000' }, { path: '' }, { line: 1.5 }, { line: 999 }, { path: 'absent.js' }, { line_text: 'another statement' }, { line_text: '   ' } ];
  for (const patch of bad) {
    const result = review({ ...raw(), findings: [{ ...raw().findings[0], ...patch }] });
    const finding = result.findings[0];
    assert.equal(finding.classification, 'new'); assert.equal(finding.identity, null);
    assert.equal(finding.line_text, null); assert.equal(finding.occurrence, null);
    assert.equal(result.citations_unresolved, 1); assert.equal(result.findings.length, 1);
    assert.equal(finding.severity, core.normalizeCitedPath(patch.path ?? 'source.js') && Number.isInteger(patch.line ?? 100) ? 'BLOCKER' : 'WARNING');
  }
  for (const text of ['a\u0000b\n', '\n', 'x'.repeat(core.SOURCE_MAX_BYTES+1)]) {
    assert.equal(core.resolveCitation({ path: 'source.js', line: 1, readSource: () => text }).citation, 'missing');
  }
  assert.equal(core.resolveCitation({ path: 'source.js', line: 2, readSource: () => 'one\n' }).citation, 'missing');
  assert.equal(core.resolveCitation({ path: 'source.js', line: 1, readSource: () => { throw Error('unreadable'); } }).citation, 'missing');
});

test('source reader accepts one regular blob, bounds and caches git reads', () => {
  let calls = [];
  const git = (args, maxBuffer) => { calls.push([args,maxBuffer]); return args[0] === 'ls-tree' ? '100644 blob '+ 'a'.repeat(40)+'\tsource.js\0' : 'hello\n'; };
  const reader = core.createSourceReader({ git, head: 'a'.repeat(40) });
  assert.equal(reader('source.js'), 'hello\n'); assert.equal(reader('source.js'), 'hello\n'); assert.equal(calls.length, 2);
  assert.equal(calls[1][1], core.SOURCE_MAX_BYTES);
  for (const tree of ['120000 blob ', '160000 commit ', '', '100644 tree ']) {
    const r = core.createSourceReader({ head: 'a'.repeat(40), git: () => tree && tree+'a'.repeat(40)+'\tsource.js\0' });
    assert.equal(r('source.js'), null);
  }
  for (const output of ['x\0', 'x'.repeat(core.SOURCE_MAX_BYTES+1)])
    assert.equal(core.createSourceReader({ head: 'a'.repeat(40), git: args => args[0] === 'ls-tree' ? '100755 blob '+'a'.repeat(40)+'\tsource.js\0' : output })('source.js'), null);
  assert.equal(core.createSourceReader({ head: 'a'.repeat(40), git: () => { throw Error('git failed'); } })('source.js'), null);
});

test('all lines map identically at context sizes 0, 3 and 50, and nearby fixes preserve identity', () => {
  for (const key of ['A','B','C']) {
    for (let line = 1; line <= 220; line++) {
      const expected = key === 'A' && [70,105,149].includes(line) ? { touched: true }
        : key === 'B' && line > 90 ? { line: line+3 }
        : key === 'C' && [81,82].includes(line) ? { touched: true }
        : { line: key === 'C' && line > 82 ? line-2 : line };
      for (const context of [0,3,50]) assert.deepEqual(core.mapLineThroughDiff('source.js', line, fixture(key+'-u'+context+'.diff')), expected, `${key} u${context} line ${line}`);
    }
    const first = review().findings[0];
    const prior = carry([first], fixture(key+'-u50.diff'), key+'.js');
    assert.equal(prior[0].delta_touch, false); assert.equal(prior[0].identity, first.identity);
    assert.equal(prior[0].line, key === 'A' ? 100 : key === 'B' ? 103 : 98);
    const second = review({ ...raw(), findings: [{ ...raw().findings[0], line: prior[0].line }], dispositions: [{ ref:'P-01', disposition:'unresolved', justification:'Still present' }] }, { priorFindings: prior, readSource: read(key+'.js') });
    assert.equal(second.findings[0].classification, 'prior');
  }
  for (const line of [70,105,149]) {
    const earlier = review({ ...raw(), findings: [{ ...raw().findings[0], line, line_text: undefined }] }).findings[0];
    assert.equal(carry([earlier],fixture('A-u50.diff'),'A.js')[0].identity, null);
  }
});

test('diff parser reads prefixes and exact counts, refuses malformed, renamed and deleted sections', () => {
  const prefix = 'diff --git a/source.js b/source.js\n--- a/source.js\n+++ b/source.js\n';
  const body = Array(50).fill(' context').concat(['----old', '++++new'], Array(50).fill(' @@content')).join('\n');
  const diff = prefix+'@@ -1,101 +1,101 @@\n'+body+'\n\\ No newline at end of file\n';
  for (let line=1; line<=101; line++) assert.deepEqual(core.mapLineThroughDiff('source.js',line,diff), line===51 ? {touched:true} : {line});
  for (const tail of ['@@ invalid\n', '@@ -1,2 +1,2 @@\n one\n', '@@ -1 +1 @@\n one\n extra\n', '@@ -2 +2 @@\n x\n@@ -1 +1 @@\n y\n', 'rename from source.js\nrename to other.js\n', 'deleted file mode 100644\n'])
    assert.deepEqual(core.mapLineThroughDiff('source.js',100,prefix+tail),{touched:true});
  assert.deepEqual(core.mapLineThroughDiff('absent.js',5,diff),{line:5});
  assert.deepEqual(core.mapLineThroughDiff('source.js',0,diff),{touched:true});
});

test('prior blockers require dispositions, unresolved stays once, resolved contradictions fail', () => {
  const prior = carry(review().findings);
  assert.throws(() => review({ ...raw(), findings: [] }, { priorFindings: prior }), code('JUDGMENT_OUTCOME_MISMATCH'));
  for (const disposition of ['resolved','disputed','unresolved']) {
    const result = review({ ...raw(), findings: [], dispositions: [{ ref:'P-01', disposition, justification:'Checked the failure' }] }, { priorFindings: prior });
    assert.equal(result.blocking_count, disposition === 'unresolved' ? 1 : 0);
    assert.equal(result.findings.filter(f=>f.severity==='WARNING').length,1);
  }
  assert.throws(() => review({ ...raw(), dispositions: [{ ref:'P-01', disposition:'resolved' }] }, { priorFindings: prior }), code('JUDGMENT_OUTCOME_MISMATCH'));
  const unresolved = review({ ...raw(), dispositions: [{ ref:'P-01', disposition:'unresolved', justification:'Still fails' }] }, { priorFindings: prior });
  assert.equal(unresolved.findings.length,2); assert.equal(unresolved.blocking_count,1);
  const touched = carry(review().findings,fixture('C-u50.diff'),'C.js');
  assert.equal(touched[0].delta_touch,false);
});

test('recorded disagreements match stored identity across shifts and survive into another round', () => {
  const first = review();
  const prior = carry(first.findings, fixture('shift-u50.diff'), 'shift.js');
  const entries = core.parseDisagreements(fixture('disagreements.json'), { priorFindings: prior });
  const carried = carry(first.findings, fixture('shift-u50.diff'), 'shift.js', entries);
  assert.equal(carried[0].disagreement.recorded_by,'operator');
  const result = review({ ...raw(), findings: [{...raw().findings[0],line:112}] }, { priorFindings:carried,readSource:read('shift.js') });
  assert.equal(result.blocking_count,0); assert.equal(result.disagreement_suppressed,1);
  assert.equal(result.findings[0].suppressed,true); assert.equal(result.findings[0].blocking,false);
  assert.equal(result.dispositions[0].source,'recorded_disagreement');
  const next = carry(result.findings,'','shift.js', entries);
  assert.equal(next[0].disagreement.reason,carried[0].disagreement.reason);
  const loaded = core.loadDisagreements({projectRoot:'/project',phaseDirName:'52-review',priorFindings:prior,readFile:()=>({text:fixture('disagreements.json'),stat:{isFile:()=>true,isSymbolicLink:()=>false}})});
  assert.match(loaded.dispositions_digest,/^[a-f0-9]{64}$/);
  for (const file of ['disagreements-invalid.json','disagreements-duplicate.json']) assert.throws(()=>core.parseDisagreements(fixture(file),{priorFindings:prior}),code('DISPOSITIONS_INVALID'));
  for (const occurrence of [0,-1,1.5]) {
    const value = JSON.parse(fixture('disagreements.json')); value.entries[0].occurrence=occurrence;
    assert.throws(()=>core.parseDisagreements(JSON.stringify(value),{priorFindings:prior}),code('DISPOSITIONS_INVALID'));
  }
  assert.throws(()=>core.parseDisagreements(fixture('disagreements.json'),{priorFindings:[]}),code('DISPOSITION_TARGET_UNKNOWN'));
  assert.throws(()=>core.parseDisagreements('x'.repeat(65537),{priorFindings:prior}),code('DISPOSITIONS_INVALID'));
  for (const type of ['symlink','directory']) assert.throws(()=>core.loadDisagreements({projectRoot:'/project',phaseDirName:'52-review',priorFindings:prior,readFile:()=>({text:'',stat:{isFile:()=>false,isSymbolicLink:()=>type==='symlink'}})}),code('DISPOSITIONS_INVALID'));
  assert.deepEqual(core.loadDisagreements({projectRoot:'/project',phaseDirName:'52-review',priorFindings:prior,readFile:()=>{throw Object.assign(Error('missing'),{code:'ENOENT'});}}),{entries:{},dispositions_digest:null});
});

test('rounds count only complete full-scope lineage, independently of ticket set and contract', () => {
  const priorVerdicts = [1,2,3].map((n)=>({head:'h'+n, sealed_at:'2026-01-0'+n, review_completeness:'complete', review_scope:n===1?'full':'delta', prior_head:n===1?null:'h'+(n-1), ticket_set_digest:String(n),contract_digest:String(n),base_commit:'base'+n,pr:n}));
  for(let n=0;n<=3;n++) {
    const actual = core.nextRound({priorVerdicts:priorVerdicts.slice(0,n),head:'current',isAncestor:()=>true});
    assert.equal(actual.rounds_used,n); assert.equal(actual.round,n===3?null:n+1);
    if(n<3) { assert.equal(actual.scope,n===0?'full':'delta'); if(n) assert.equal(actual.deltaBase,'h'+n); }
    else assert.equal(actual.state,'limit');
  }
  assert.equal(core.lineageComplete({verdict:priorVerdicts[2],priorVerdicts}),true);
  const incomplete = [{...priorVerdicts[0],review_completeness:'incomplete'},priorVerdicts[1]];
  assert.equal(core.nextRound({priorVerdicts:incomplete,head:'current',isAncestor:()=>true}).round,1);
  assert.equal(core.lineageComplete({verdict:priorVerdicts[1],priorVerdicts:incomplete}),false);
  assert.equal(core.nextRound({priorVerdicts,head:'current',isAncestor:()=>false}).round,1);
  assert.deepEqual([1,2,3,4,5].map(core.repairAllowed),[true,true,false,false,false]);
});

test('the lineage bound is its own constant and leaves the spend limits where they were', () => {
  assert.equal(core.LINEAGE_BOUND, 32);
  assert.equal(core.ROUND_CAP, 3);
  assert.equal(core.ROUND_CEILING, 5);
  assert.notEqual(core.LINEAGE_BOUND, core.ROUND_CEILING);
});

test('normalization accepts rounds up to the lineage bound and refuses the next', () => {
  const extension = { operator: 'operator', reason: 'one more round', at: '2026-11-02T10:00:00.000Z' };
  for (const round of [1, 2, 3]) assert.equal(review(raw(), { round }).findings.length, 2);
  for (const round of [4, 5, 6, 31, 32]) assert.equal(review(raw(), { round, extension }).findings.length, 2);
  assert.throws(() => review(raw(), { round: 33, extension }), error => error.code === 'INVALID_RESULT' && error.message === 'invalid review round or scope');
  assert.throws(() => review(raw(), { round: 33 }), code('INVALID_RESULT'));
});

test('packet hides host digests, binds subject identity and refuses missing vocabulary', () => {
  const identity = {id:'subject',repository:'/repo',pr:1,head:'h',base_commit:'b',merge_base:'m',base_tree:'t',ticket_set_digest:'d'};
  const options = {subject:'subject',identity,exactDiff:'',integrationBase:'main',ticketSet:[],planAcceptance:[],priorFindings:carry(review().findings),round:{round:1,scope:'full'},changeMetadata:{},referenceDigest:'a'.repeat(64)};
  const packet = core.assemblePacket(options);
  assert.equal(packet.focused.id,'subject'); assert.equal(packet.review_contract,core.CONTRACT_ID);
  assert(!Object.hasOwn(packet.prior_findings[0],'identity')); assert(!Object.hasOwn(packet.prior_findings[0],'stored_identity'));
  const retained = core.assemblePacket({ ...options, priorFindings: [{ ...options.priorFindings[0], disagreement_identity: 'a'.repeat(64) }] });
  assert(!Object.hasOwn(retained.prior_findings[0], 'disagreement_identity'));
  for(const key of ['exactDiff','integrationBase','ticketSet','planAcceptance','priorFindings']) { const value={...options}; delete value[key]; assert.throws(()=>core.assemblePacket(value)); }
  assert.throws(()=>core.assemblePacket({...options,subject:'different'}));
  const key = core.reuseKey({head:'h',baseCommit:'b',contractDigest:'c'});
  assert.notEqual(key,core.reuseKey({head:'h',baseCommit:'other',contractDigest:'c'}));
  assert.notEqual(key,core.reuseKey({head:'h',baseCommit:'b',contractDigest:'other'}));
});

test('evidence demotion covers every missing blocker field and unresolved prior input cannot match', () => {
  for (const patch of [{path:null},{line:0},{line:'100'},{failure_scenario:''},{failure_scenario:null},{fix_ticket:null},{fix_ticket:{title:'Incomplete'}}]) {
    const result=review({...raw(),findings:[{...raw().findings[0],...patch}]});
    assert.equal(result.demoted_for_evidence,1); assert.equal(result.findings[0].severity,'WARNING'); assert.equal(result.blocking_count,0);
  }
  const first=review({...raw(),findings:[{...raw().findings[0],line_text:'wrong quote'}]});
  const prior=carry(first.findings);
  assert.equal(prior[0].stored_identity,null);assert.equal(prior[0].identity,null);assert.equal(prior[0].delta_touch,false);
  const second=review({...raw(),findings:[{...raw().findings[0],line_text:'wrong quote'}],dispositions:[{ref:'P-01',disposition:'unresolved',justification:'Still fails'}]},{priorFindings:prior});
  assert.equal(second.findings.filter(f=>f.classification==='new').length,1);
  assert.equal(second.citations_unresolved,1);assert.equal(second.blocking_count,2);
});

test('disposition bounds refuse unknown, duplicate or missing justification and malformed carrier entries', () => {
  const prior=carry(review().findings);
  for(const dispositions of [[{ref:'P-99',disposition:'resolved'}],[{ref:'P-01',disposition:'unresolved'}],[{ref:'P-01',disposition:'disputed'}],[{ref:'P-01',disposition:'resolved'},{ref:'P-01',disposition:'resolved'}]])
    assert.throws(()=>review({...raw(),findings:[],dispositions},{priorFindings:prior}),code('JUDGMENT_OUTCOME_MISMATCH'));
  for(const patch of [{reason:'x'.repeat(1025)},{recorded_by:'x'.repeat(129)},{line_text:'x'.repeat(1025)},{path:'../escape'},{occurrence:'1'},{rule:'not-a-carrier-field'}]) {
    const value=JSON.parse(fixture('disagreements.json'));Object.assign(value.entries[0],patch);
    assert.throws(()=>core.parseDisagreements(JSON.stringify(value),{priorFindings:prior}),code('DISPOSITIONS_INVALID'));
  }
  const value=JSON.parse(fixture('disagreements.json'));value.entries=Array(129).fill(value.entries[0]);
  assert.throws(()=>core.parseDisagreements(JSON.stringify(value),{priorFindings:prior}),code('DISPOSITIONS_INVALID'));
  assert.throws(()=>core.parseDisagreements('{',{priorFindings:prior}),code('DISPOSITIONS_INVALID'));
});

test('untouched context warnings remain, changed warnings leave, and missing current citations never vanish', () => {
  const finding=review({...raw(),findings:[{id:'WR-01',severity:'WARNING',path:'source.js',line:105,summary:'A changed statement'}]}).findings[0];
  const prior=carry([finding],fixture('A-u50.diff'),'A.js');
  assert.equal(prior[0].delta_touch,true);assert.equal(prior[0].identity,null);
  assert.equal(review({...raw(),findings:[]},{priorFindings:prior,readSource:read('A.js')}).findings.length,0);
  const returned=review({...raw(),findings:[{...raw().findings[0],line:105,line_text:'const repaired105 = true;'}]},{priorFindings:prior,readSource:read('A.js')});
  assert.equal(returned.findings[0].classification,'new');assert.equal(returned.findings[0].severity,'BLOCKER');
  const noSource=review({...raw(),findings:[raw().findings[0]]},{readSource:()=>null});
  assert.equal(noSource.findings[0].severity,'BLOCKER');assert.equal(noSource.findings[0].classification,'new');
});

test('diff sections support standalone unified, spaces and Git quoted UTF-8 paths', () => {
  const hunk='@@ -1,2 +1,3 @@\n one\n+inserted\n two\n';
  for(const file of ['source.js','space name.js']) {
    const diff=`--- a/${file}\n+++ b/${file}\n${hunk}`;
    assert.deepEqual(core.mapLineThroughDiff(file,2,diff),{line:3});
  }
  const file='é.js', quoted='"a/\\303\\251.js" "b/\\303\\251.js"';
  assert.deepEqual(core.mapLineThroughDiff(file,2,'diff --git '+quoted+'\n--- "a/\\303\\251.js"\n+++ "b/\\303\\251.js"\n'+hunk),{line:3});
  const noNewlineExtra='diff --git a/source.js b/source.js\n@@ -1 +1 @@\n one\n\\ No newline at end of file\n extra\n';
  assert.deepEqual(core.mapLineThroughDiff('source.js',4,noNewlineExtra),{touched:true});
});

test('a recorded disagreement stays on its original twin through three rounds', () => {
  const first = review({ ...raw(), findings: [2,4,6].map((line, index) => ({
    ...raw().findings[0], id: 'CR-' + index, line, line_text: 'return null;',
  })) }, { readSource: read('twins.js') });
  const text = JSON.stringify({ schema: 'shipyard.code-review-disagreements.v1', entries: [{
    path: 'source.js', line_text: 'return null;', occurrence: 2,
    reason: 'The middle caller handles absence', recorded_by: 'operator',
  }] });
  let carried = carry(first.findings, '', 'twins.js');
  const entries = core.parseDisagreements(text, { priorFindings: carried });
  carried = carry(first.findings, fixture('twins.diff'), 'twins-added.js', entries);
  const second = review({ ...raw(), findings: [], dispositions: [
    { ref: 'P-01', disposition: 'unresolved', justification: 'First caller still fails' },
    { ref: 'P-03', disposition: 'unresolved', justification: 'Last caller still fails' },
  ] }, { round: 2, scope: 'delta', priorFindings: carried, readSource: read('twins-added.js') });
  assert.deepEqual(second.findings.map(f => [f.line, f.suppressed === true]), [[3,false],[5,true],[7,false]]);
  const latest = carry(second, '', 'twins-added.js');
  const unchangedFile = core.parseDisagreements(text, { priorFindings: latest });
  const thirdPrior = carry(second, '', 'twins-added.js', unchangedFile);
  assert.deepEqual(thirdPrior.map(f => Boolean(f.disagreement)), [false,true,false]);
  const third = review({ ...raw(), findings: [], dispositions: second.dispositions.filter(d => d.source === 'reviewer') },
    { round: 3, scope: 'delta', priorFindings: thirdPrior, readSource: read('twins-added.js') });
  assert.deepEqual(third.findings.map(f => [f.line, f.suppressed === true]), [[3,false],[5,true],[7,false]]);
  assert.equal(third.blocking_count, 2);
  assert.equal(third.disagreement_suppressed, 1);
});

test('a single recorded target remains known after its occurrence ordinal changes', () => {
  const first = review({ ...raw(), findings: [{ ...raw().findings[0], line: 4, line_text: 'return null;' }] }, { readSource: read('twins.js') });
  const text = JSON.stringify({ schema: 'shipyard.code-review-disagreements.v1', entries: [{
    path: 'source.js', line_text: 'return null;', occurrence: 2, reason: 'Caller handles absence', recorded_by: 'operator',
  }] });
  const entries = core.parseDisagreements(text, { priorFindings: carry(first.findings, '', 'twins.js') });
  const prior = carry(first.findings, fixture('twins.diff'), 'twins-added.js', entries);
  const second = review({ ...raw(), findings: [] }, { round: 2, scope: 'delta', priorFindings: prior, readSource: read('twins-added.js') });
  const latest = carry(second, '', 'twins-added.js');
  const reloaded = core.parseDisagreements(text, { priorFindings: latest });
  const thirdPrior = carry(second, '', 'twins-added.js', reloaded);
  assert.equal(thirdPrior[0].disagreement.reason, 'Caller handles absence');
  const third = review({ ...raw(), findings: [] }, { round: 3, scope: 'delta', priorFindings: thirdPrior, readSource: read('twins-added.js') });
  assert.equal(third.blocking_count, 0);
  assert.equal(third.disagreement_suppressed, 1);
});

test('colliding boundary-size finding labels remain deterministic, unique and within 128 UTF-8 bytes', () => {
  for (const id of ['x'.repeat(128), 'é'.repeat(64), '界'.repeat(42) + 'ab']) {
    const first = review({ ...raw(), findings: [{ ...raw().findings[0], id }] });
    const prior = carry(first.findings);
    const result = { ...raw(), findings: [{ id, severity: 'WARNING', summary: 'Another statement', path: 'source.js', line: 101 }],
      dispositions: [{ ref: 'P-01', disposition: 'unresolved', justification: 'Still fails' }] };
    const options = { round: 2, scope: 'delta', priorFindings: prior };
    const second = review(result, options);
    assert.equal(new Set(second.findings.map(f => f.id)).size, 2);
    for (const finding of second.findings) assert(Buffer.byteLength(finding.id) <= 128, finding.id);
    assert.deepEqual(second, review(result, options));
  }
});

test('retained disagreements keep their original carrier identity and ignore model-supplied bindings', () => {
  const first = review({ ...raw(), findings: [{ ...raw().findings[0], line: 4, line_text: 'return null;' }] }, { readSource: read('twins.js') });
  const entry = { path: 'source.js', line_text: 'return null;', occurrence: 2, reason: 'Caller handles absence', recorded_by: 'operator' };
  const text = JSON.stringify({ schema: 'shipyard.code-review-disagreements.v1', entries: [entry] });
  const disagreements = core.parseDisagreements(text, { priorFindings: carry(first.findings, '', 'twins.js') });
  const priorFindings = carry(first.findings, fixture('twins.diff'), 'twins-added.js', disagreements);
  const second = review({ ...raw(), findings: [] }, { round: 2, scope: 'delta', priorFindings, readSource: read('twins-added.js') });
  const latest = carry(second, '', 'twins-added.js');
  const duplicate = JSON.stringify({ schema: 'shipyard.code-review-disagreements.v1', entries: [entry, entry] });
  assert.throws(() => core.parseDisagreements(duplicate, { priorFindings: latest }), code('DISPOSITIONS_INVALID'));
  assert.throws(() => core.parseDisagreements(JSON.stringify({ schema: 'shipyard.code-review-disagreements.v1', entries: [{ ...entry, occurrence: 3 }] }), { priorFindings: latest }), code('DISPOSITION_TARGET_UNKNOWN'));
  assert.equal(latest[0].disagreement_identity, first.findings[0].identity);
  const forged = review({ ...raw(), findings: [{ ...raw().findings[0], disagreement_identity: first.findings[0].identity, suppressed: true }] });
  assert.equal(forged.blocking_count, 1);
  assert(!Object.hasOwn(forged.findings[0], 'disagreement_identity'));
});

test('generated collision labels cannot steal a model label reserved elsewhere in the index', () => {
  const id = 'x'.repeat(128);
  const first = review({ ...raw(), findings: [{ ...raw().findings[0], id }] });
  const priorFindings = carry(first.findings);
  const reserved = 'finding-3-' + require('node:crypto').createHash('sha256').update(id).digest('hex');
  const result = { ...raw(), findings: [
    { id, severity: 'WARNING', summary: 'Another statement', path: 'source.js', line: 101 },
    { id: reserved, severity: 'WARNING', summary: 'A third statement', path: 'source.js', line: 102 },
  ], dispositions: [{ ref: 'P-01', disposition: 'unresolved', justification: 'Still fails' }] };
  const normalized = review(result, { priorFindings });
  assert.equal(normalized.findings.length, 3);
  assert.equal(new Set(normalized.findings.map(finding => finding.id)).size, 3);
  assert.equal(normalized.findings[1].id, reserved);
  assert(normalized.findings.every(finding => Buffer.byteLength(finding.id) <= 128));
});

test('a recorded WARNING keeps its original severity and sealable shape when returned as a BLOCKER', () => {
  const first = review({ ...raw(), findings: [{ ...raw().findings[0], severity: 'WARNING' }] });
  const priorFindings = carry(first.findings, '', 'source.js', {
    [first.findings[0].identity]: { reason: 'The caller handles this case', recorded_by: 'operator' },
  });
  const second = review({ ...raw(), findings: [raw().findings[0]] }, { priorFindings });
  assert.equal(second.findings.length, 1);
  assert.equal(second.findings[0].severity, 'WARNING');
  assert.equal(second.findings[0].suppressed, true);
  assert.equal(second.blocking_count, 0);
  assert.equal(second.disagreement_suppressed, 1);
  assert(!Object.hasOwn(second.findings[0], 'fix_ticket'));
});

test('coverage and permanent round costs stay independent across expanding and non-expanding bases', () => {
  const isAncestor = (a, b) => ['A', 'B', 'H', 'I'].indexOf(a) <= ['A', 'B', 'H', 'I'].indexOf(b);
  const full = { head: 'H', review_scope: 'full', review_completeness: 'complete', sealed_at: '1',
    coverage_range: { from: 'B', to: 'H', merge_base: 'B' } };
  const options = { priorVerdicts: [full], head: 'H', isAncestor, mergeBase: 'A' };
  assert.deepEqual(core.nextRound(options), { round: 2, state: 'ready', scope: 'full', rounds_used: 1,
    priorHead: 'H', deltaBase: null });
  assert.equal(core.nextRound({ ...options, mergeBase: 'B' }).scope, 'delta');
  assert.equal(core.nextRound({ ...options, mergeBase: 'H' }).scope, 'delta');
  const unsafe = { head: 'H', prior_head: 'H', review_scope: 'delta', review_completeness: 'complete', sealed_at: '2',
    coverage_range: { from: 'H', to: 'H', merge_base: 'A' } };
  const later = { ...unsafe, head: 'I', sealed_at: '3', coverage_range: { from: 'H', to: 'I', merge_base: 'B' } };
  const history = [full, unsafe, later];
  assert.equal(core.countableVerdicts({ priorVerdicts: history, head: 'I', isAncestor }).length, 3);
  assert.equal(core.coverageComplete({ verdict: unsafe, priorVerdicts: history, mergeBase: 'A', isAncestor }), false);
  assert.equal(core.coverageComplete({ verdict: later, priorVerdicts: history, mergeBase: 'B', isAncestor }), false);
  assert.equal(core.nextRound({ ...options, priorVerdicts: history, head: 'I' }).state, 'limit');
  const refresh = { ...full, sealed_at: '2', coverage_range: { from: 'A', to: 'H', merge_base: 'A' } };
  assert.equal(core.nextRound({ ...options, priorVerdicts: [full, refresh] }).round, 3);
  assert.equal(core.nextRound({ ...options, priorVerdicts: [full, refresh] }).scope, 'delta');
  assert.equal(core.nextRound({ ...options, priorVerdicts: [{ ...full, review_completeness: 'incomplete' }] }).round, 1);
  assert.equal(core.coverageComplete({ verdict: { ...full, coverage_range: null }, priorVerdicts: [], mergeBase: 'B', isAncestor }), false);
  assert.throws(() => core.coverageComplete({ verdict: full, priorVerdicts: [], mergeBase: 'B',
    isAncestor() { throw Error('Git unavailable'); } }), /Git unavailable/);
});

test('roundLookup equals the countable verdicts joined with the next round for every history', () => {
  const verdict = n => ({ head: 'h' + n, sealed_at: '2026-01-0' + n, review_completeness: 'complete', verdict: 'needs-fix',
    review_scope: n === 1 ? 'full' : 'delta', prior_head: n === 1 ? null : 'h' + (n - 1), answer_authenticated: true });
  const all = [1, 2, 3].map(verdict), isAncestor = () => true, readRecords = () => [];
  const histories = [];
  for (const mergeBase of [undefined, 'm'])
    for (let used = 0; used <= 3; used++) histories.push({ priorVerdicts: all.slice(0, used), head: 'current', isAncestor, mergeBase, readRecords });
  histories.push({ priorVerdicts: [{ ...all[0], review_completeness: 'incomplete' }, all[1]], head: 'current', isAncestor, readRecords });
  histories.push({ priorVerdicts: all.slice(0, 2), head: 'current', readRecords, isAncestor: head => head !== 'h2' });
  histories.push({ priorVerdicts: [all[0], { ...all[1], answer_authenticated: false }], head: 'current', isAncestor, readRecords });
  histories.push({ priorVerdicts: [all[0], { ...all[1], answer_authenticated: false }], head: 'current', isAncestor, readRecords, mergeBase: 'm' });
  for (const history of histories) {
    const countable = core.countableVerdicts(history), next = core.nextRound(history);
    const budget = core.reviewBudget({ countable, prior: history.priorVerdicts, head: history.head });
    assert.deepEqual(core.roundLookup(history), { countable, ...next, limit: 3, extension: null,
      slot: next.state === 'ready' ? budget.spent + 1 : null, spent: budget.spent, budget });
  }
  assert.equal(core.roundLookup(histories[3]).state, 'limit');
  assert.equal(core.roundLookup(histories[1]).countable.length, 1);
  assert.equal(core.roundLookup(histories.at(-3)).countable.length, 1);
});

test('the limit is the cap plus the valid records, clamped to the ceiling, and consumption comes from the sealed history', () => {
  const heads = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'], isAncestor = (a, b) => heads.indexOf(a) <= heads.indexOf(b);
  const verdict = n => ({ head: heads[n - 1], sealed_at: `2026-02-0${n}`, review_completeness: 'complete', verdict: 'needs-fix',
    review_scope: n === 1 ? 'full' : 'delta', prior_head: n === 1 ? null : heads[n - 2], answer_authenticated: true });
  const rec = (head, extra = {}) => ({ head, base_commit: 'B', operator: 'Ada', created_at: '2026-02-03T12:00:00.000Z', reason: 'why', ...extra });
  const look = (sealed, records, head, baseCommit = 'B') => {
    const { limit, state, round, extension } = core.roundLookup({ priorVerdicts: [1, 2, 3, 4, 5].slice(0, sealed).map(verdict),
      head, baseCommit, isAncestor, readRecords: () => records });
    return { limit, state, round, extension };
  };
  const owed = (limit, round) => ({ limit, state: 'ready', round, extension: null });
  const limited = limit => ({ limit, state: 'limit', round: null, extension: null });
  const grant = { operator: 'Ada', at: '2026-02-03T12:00:00.000Z', reason: 'why' };
  assert.deepEqual(look(3, [], 'H4'), limited(3));
  assert.deepEqual(look(3, [rec('H4')], 'H4'), { ...owed(4, 4), extension: grant });
  assert.deepEqual(look(4, [rec('H4')], 'H5'), limited(4));
  assert.deepEqual(look(4, [rec('H4'), rec('H5')], 'H5'), { ...owed(5, 5), extension: grant });
  assert.deepEqual(look(5, [rec('H4'), rec('H5'), rec('H6')], 'H6'), { ...limited(5), extension: grant });
  assert.deepEqual(look(3, [rec('H4'), rec('H4', { base_commit: 'C' })], 'H4'), { ...owed(4, 4), extension: grant });
  for (const [name, records, head, base, sealed = 3] of [['head moved with no verdict for it', [rec('H4')], 'H5'],
    ['base differs', [rec('H4')], 'H4', 'C'], ['verdict sealed before the record', [rec('H3')], 'H4'],
    ['record head not in the history', [rec('X')], 'H4'],
    ['a later verdict for another head', [rec('X')], 'H5', 'B', 4],
    ['verdict sealed in the same instant as the record', [rec('H3', { created_at: '2026-02-03' })], 'H4']])
    assert.deepEqual(look(sealed, records, head, base), limited(3), name);
  assert.equal(core.ROUND_CEILING, 5);
  assert.deepEqual([3, 4, 5].map(limit => core.limitMessage({ limit })), ['three', 'four', 'five'].map(word =>
    `${word} rounds are spent; no further review can launch`));
  for (const sealed of [0, 2]) assert.deepEqual(core.roundLookup({ priorVerdicts: [1, 2].slice(0, sealed).map(verdict), head: 'H3',
    isAncestor, readRecords() { throw Error('read below the cap'); } }).limit, 3);
});

test('an extended round is owed only as a delta with a record for the current head, never as a full review', () => {
  const order = ['B0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'], isAncestor = (a, b) => order.indexOf(a) <= order.indexOf(b);
  const verdict = n => ({ head: 'H' + n, sealed_at: '2026-03-0' + n, review_completeness: 'complete', answer_authenticated: true, verdict: 'needs-fix',
    review_scope: n === 1 ? 'full' : 'delta', prior_head: n === 1 ? null : 'H' + (n - 1),
    coverage_range: { from: n === 1 ? 'B0' : 'H' + (n - 1), to: 'H' + n, merge_base: 'B0' } });
  const rec = (head, created_at = '2026-03-03T12:00:00.000Z') => ({ head, base_commit: 'B', operator: 'Ada', created_at, reason: 'why' });
  const look = (sealed, head, records, mergeBase = 'B0') => core.roundLookup({ priorVerdicts: [1, 2, 3, 4].slice(0, sealed).map(verdict),
    head, baseCommit: 'B', mergeBase, isAncestor, readRecords: () => records });
  const grant = { operator: 'Ada', at: '2026-03-03T12:00:00.000Z', reason: 'why' };
  const ready = look(3, 'H4', [rec('H4')]);
  assert.deepEqual([ready.state, ready.round, ready.scope, ready.deltaBase, ready.limit], ['ready', 4, 'delta', 'H3', 4]);
  const { countable, slot, spent, budget, ...refused } = look(3, 'H4', [rec('H4')], 'H4');
  assert.equal(countable.length, 3);
  assert.deepEqual([slot, spent, budget.lineage], [null, 3, 3]);
  assert.deepEqual(refused, { round: null, state: 'limit', rounds_used: 3, limit: 4, extension: grant, reason: 'no-delta' });
  const { countable: fifth, slot: fifthSlot, spent: fifthSpent, budget: fifthBudget, ...refusedFifth } = look(4, 'H5', [rec('H4'), rec('H5')], 'H5');
  assert.equal(fifth.length, 4);
  assert.deepEqual([fifthSlot, fifthSpent, fifthBudget.lineage], [null, 4, 4]);
  assert.deepEqual(refusedFifth, { round: null, state: 'limit', rounds_used: 4, limit: 5, extension: grant, reason: 'no-delta' });
  const early = rec('H3', '2026-03-02T12:00:00.000Z');
  for (const [sealed, head, records, limit] of [[3, 'H4', [early], 4], [4, 'H5', [early, rec('H4', '2026-03-02T12:00:00.000Z')], 5]]) {
    const { countable: used, slot: usedSlot, spent: usedSpent, budget: usedBudget, ...result } = look(sealed, head, records);
    assert.equal(used.length, sealed);
    assert.deepEqual([usedSlot, usedSpent, usedBudget.lineage], [null, sealed, sealed]);
    assert.deepEqual(result, { round: null, state: 'limit', rounds_used: sealed, limit, extension: null, reason: 'no-record' });
  }
  assert.equal(look(3, 'H4', []).reason, 'spent');
  assert.deepEqual(['spent', 'no-record', 'no-delta'].map(reason => core.limitMessage({ limit: 4, reason })), [
    'four rounds are spent; no further review can launch',
    'no extension record bound to this head exists; no further review can launch',
    'the extended round must be a delta from the last counted review; the coverage chain does not allow one, so no full review will run']);
});

test('finalSet is true only for a non-empty set whose every ticket merged', () => {
  const entry = (id, evidence) => ({ id, row: {}, ...(evidence ? { evidence } : {}) });
  assert.equal(core.finalSet([]), false);
  assert.equal(core.finalSet(undefined), false);
  assert.equal(core.finalSet([entry('T-1', { status: 'merged' }), entry('T-2', { status: 'merged', pr: 7 })]), true);
  assert.equal(core.finalSet([entry('T-1', { status: 'merged' }), entry('T-2', { status: 'open' })]), false);
  assert.equal(core.finalSet([entry('T-1', { status: 'merged' }), entry('T-2')]), false);
  assert.equal(core.finalSet([entry('T-1', {})]), false);
});

test('the review bounds are named constants beside the unchanged spend limits', () => {
  assert.deepEqual([core.ROUND_CAP, core.ROUND_CEILING, core.LINEAGE_BOUND, core.PORTION_BOUND, core.FINAL_BOUND, core.INCOMPLETE_BOUND],
    [3, 5, 32, 24, 8, 2]);
  assert.deepEqual([1, 2, 3, 4, 5].map(core.repairAllowed), [true, true, false, false, false]);
});

test('the budget separates lineage, finals, portions, spent rounds and incomplete finals of the head', () => {
  const entry = (extra = {}) => ({ head: 'H', review_completeness: 'complete', verdict: 'pass', ...extra });
  const countable = [entry({ verdict: 'needs-fix' }), entry({ review_slot: 1, verdict: 'needs-fix' }),
    entry({ review_slot: null, verdict: 'needs-fix' }), entry({ review_slot: null }), entry({ review_slot: 2 })];
  const incomplete = (extra = {}) => entry({ review_completeness: 'incomplete', verdict: 'incomplete', ...extra });
  const prior = [...countable, incomplete({ review_slot: 3 }), incomplete({ head: 'other', review_slot: 3 }),
    incomplete({ review_slot: null }), incomplete(), entry({ review_slot: 4 })];
  assert.deepEqual(core.reviewBudget({ countable, prior, head: 'H' }), { lineage: 5, finals: 3, portions: 2, spent: 2, incompleteOnHead: 2 });
  assert.deepEqual(core.reviewBudget({ countable: [], head: 'H' }), { lineage: 0, finals: 0, portions: 0, spent: 0, incompleteOnHead: 0 });
});

test('only a needs-fix final spends a round, so passes lengthen the lineage without spending', () => {
  const heads = Array.from({ length: 40 }, (_, index) => `H${index + 1}`);
  const entry = (index, extra = {}) => ({ head: heads[index], sealed_at: `2026-04-01T00:00:${String(index).padStart(2, '0')}Z`,
    review_completeness: 'complete', review_scope: index === 0 ? 'full' : 'delta', prior_head: index === 0 ? null : heads[index - 1],
    answer_authenticated: true, verdict: 'pass', ...extra });
  const history = extras => extras.map((extra, index) => entry(index, extra));
  const forbidden = () => { throw Error('the record store was read'); };
  const look = (priorVerdicts, options = {}) => core.roundLookup({ priorVerdicts, head: 'HX', baseCommit: 'B',
    isAncestor: () => true, readRecords: forbidden, ...options });
  const fix = { verdict: 'needs-fix' }, pass = {}, portion = { review_slot: null };
  const grant = { head: 'HX', base_commit: 'B', operator: 'Ada', created_at: '2026-04-02T00:00:00.000Z', reason: 'why' };

  const passes = look(history([pass, pass, pass]));
  assert.deepEqual([passes.state, passes.round, passes.scope, passes.slot, passes.spent, passes.limit, passes.extension],
    ['ready', 4, 'delta', 1, 0, 3, null]);
  assert.deepEqual(passes.budget, { lineage: 3, finals: 3, portions: 0, spent: 0, incompleteOnHead: 0 });

  const two = look(history([fix, fix, pass]));
  assert.deepEqual([two.state, two.round, two.slot, two.spent], ['ready', 4, 3, 2]);

  const spent = look(history([fix, fix, fix]), { readRecords: () => [] });
  assert.deepEqual([spent.state, spent.round, spent.reason, spent.slot, spent.spent, spent.rounds_used], ['limit', null, 'spent', null, 3, 3]);

  const extended = look(history([fix, fix, fix]), { readRecords: () => [grant] });
  assert.deepEqual([extended.state, extended.round, extended.scope, extended.slot, extended.spent, extended.limit], ['ready', 4, 'delta', 4, 3, 4]);
  assert.deepEqual(extended.extension, { operator: 'Ada', at: grant.created_at, reason: 'why' });

  const mixed = look(history([fix, pass, fix, pass, fix]), { readRecords: () => [] });
  assert.deepEqual([mixed.state, mixed.reason, mixed.spent, mixed.budget.lineage], ['limit', 'spent', 3, 5]);

  const next = { priorVerdicts: history([pass, pass, pass]), head: 'HX', isAncestor: () => true };
  assert.equal(core.nextRound(next).state, 'limit');
  assert.deepEqual(core.nextRound({ ...next, spent: 2 }), { round: 4, state: 'ready', scope: 'delta', rounds_used: 3, priorHead: 'H3', deltaBase: 'H3' });
  assert.equal(core.nextRound({ ...next, spent: 3 }).reason, 'spent');
  assert.equal(core.nextRound({ ...next, spent: 0, limit: 3 }).state, 'ready');
});

test('eight complete finals stop a final lookup before the record store is read', () => {
  const heads = Array.from({ length: 12 }, (_, index) => `H${index + 1}`);
  const entry = (index, extra = {}) => ({ head: heads[index], sealed_at: `2026-05-01T00:00:${String(index).padStart(2, '0')}Z`,
    review_completeness: 'complete', review_scope: index === 0 ? 'full' : 'delta', prior_head: index === 0 ? null : heads[index - 1],
    answer_authenticated: true, verdict: 'pass', ...extra });
  const forbidden = () => { throw Error('the record store was read'); };
  const look = priorVerdicts => core.roundLookup({ priorVerdicts, head: 'HX', baseCommit: 'B', isAncestor: () => true, readRecords: forbidden });
  const eight = Array.from({ length: 8 }, (_, index) => entry(index, index < 2 ? { verdict: 'needs-fix' } : {}));
  const { countable, ...ceiling } = look(eight);
  assert.equal(countable.length, 8);
  assert.deepEqual(ceiling, { round: null, state: 'limit', rounds_used: 8, reason: 'ceiling', limit: 3, extension: null, slot: null, spent: 2,
    budget: { lineage: 8, finals: 8, portions: 0, spent: 2, incompleteOnHead: 0 } });
  const allSpent = look(Array.from({ length: 8 }, (_, index) => entry(index, { verdict: 'needs-fix' })));
  assert.deepEqual([allSpent.state, allSpent.reason, allSpent.spent], ['limit', 'ceiling', 8]);
  const seven = look(eight.slice(0, 7));
  assert.deepEqual([seven.state, seven.round, seven.slot, seven.spent], ['ready', 8, 3, 2]);
  const portions = Array.from({ length: 8 }, (_, index) => entry(index, { review_slot: null }));
  assert.equal(look(portions).state, 'ready');
  assert.equal(look(portions).slot, 1);
});

test('two incomplete finals of the current head stop a final lookup and one does not', () => {
  const incomplete = (extra = {}) => ({ head: 'HX', review_completeness: 'incomplete', review_scope: 'full', prior_head: null,
    answer_authenticated: true, verdict: 'incomplete', sealed_at: '2026-06-01T00:00:00Z', ...extra });
  const forbidden = () => { throw Error('the record store was read'); };
  const look = priorVerdicts => core.roundLookup({ priorVerdicts, head: 'HX', baseCommit: 'B', isAncestor: () => true, readRecords: forbidden });
  const { countable, ...stopped } = look([incomplete({ review_slot: 1 }), incomplete({ review_slot: 2 })]);
  assert.equal(countable.length, 0);
  assert.deepEqual(stopped, { round: null, state: 'limit', rounds_used: 0, reason: 'incomplete', limit: 3, extension: null, slot: null, spent: 0,
    budget: { lineage: 0, finals: 0, portions: 0, spent: 0, incompleteOnHead: 2 } });
  assert.equal(look([incomplete({ review_slot: 1 }), incomplete()]).reason, 'incomplete');
  const one = look([incomplete({ review_slot: 1 })]);
  assert.deepEqual([one.state, one.round, one.slot, one.budget.incompleteOnHead], ['ready', 1, 1, 1]);
  assert.equal(look([incomplete({ review_slot: 1 }), incomplete({ head: 'HY', review_slot: 2 })]).state, 'ready');
  assert.equal(look([incomplete({ review_slot: 1 }), incomplete({ review_slot: null })]).state, 'ready');
});

test('a portion lookup never reads the record store, owns no slot and stops at 24 portions or the lineage bound', () => {
  const heads = Array.from({ length: 40 }, (_, index) => `H${index + 1}`);
  const entry = (index, extra = {}) => ({ head: heads[index], sealed_at: `2026-07-01T00:00:${String(index).padStart(2, '0')}Z`,
    review_completeness: 'complete', review_scope: index === 0 ? 'full' : 'delta', prior_head: index === 0 ? null : heads[index - 1],
    answer_authenticated: true, verdict: 'pass', ...extra });
  const history = (count, extra) => Array.from({ length: count }, (_, index) => entry(index, typeof extra === 'function' ? extra(index) : extra));
  const forbidden = () => { throw Error('the record store was read'); };
  const look = (priorVerdicts, portion) => core.roundLookup({ priorVerdicts, head: 'HX', baseCommit: 'B', isAncestor: () => true,
    readRecords: forbidden, portion });

  const spentThree = look(history(3, { verdict: 'needs-fix' }), true);
  assert.deepEqual([spentThree.state, spentThree.round, spentThree.scope, spentThree.slot, spentThree.extension, spentThree.limit, spentThree.spent],
    ['ready', 4, 'delta', null, null, 32, 3]);
  assert.deepEqual(look([], true), { countable: [], round: 1, state: 'ready', scope: 'full', rounds_used: 0, priorHead: null, deltaBase: null,
    limit: 32, extension: null, slot: null, spent: 0, budget: { lineage: 0, finals: 0, portions: 0, spent: 0, incompleteOnHead: 0 } });

  assert.equal(look(history(23, { review_slot: null }), true).state, 'ready');
  const full = look(history(24, { review_slot: null }), true);
  assert.deepEqual([full.state, full.round, full.reason, full.slot, full.rounds_used], ['limit', null, 'portions', null, 24]);
  assert.equal(look(history(24, { review_slot: null })).state, 'ready');
  assert.equal(look(history(24, { review_slot: null })).slot, 1);

  const lineage = history(32, index => (index < 8 ? {} : { review_slot: null }));
  for (const portion of [false, true]) {
    const refused = look(lineage, portion);
    assert.deepEqual([refused.state, refused.round, refused.reason, refused.slot, refused.rounds_used], ['limit', null, 'lineage', null, 32], String(portion));
  }
  assert.equal(look(lineage.slice(0, 31).map(value => ({ ...value, review_slot: null })), true).reason, 'portions');
});

test('the limit message names each new refusal and keeps the spent wording', () => {
  assert.equal(core.limitMessage({ limit: 3, reason: 'ceiling' }), 'eight complete final reviews have run; no further review can launch');
  assert.equal(core.limitMessage({ limit: 3, reason: 'incomplete' }), 'two reviews of this head were incomplete; no further review can launch');
  assert.equal(core.limitMessage({ limit: 3, reason: 'portions' }), 'the portion reviews of this epic are used up; no further portion can launch');
  assert.equal(core.limitMessage({ limit: 3, reason: 'lineage' }), 'the review lineage of this epic is at its bound; no further review can launch');
  assert.equal(core.limitMessage({ limit: 3, reason: 'spent' }), 'three rounds are spent; no further review can launch');
});

test('the part budget is one weight bound per runtime', () => {
  assert.deepEqual({ ...core.PART_BUDGET }, { claude: 40000, codex: 10000 });
  assert.ok(Object.isFrozen(core.PART_BUDGET));
});

function referenceCitation({ path: file, line, quotedText, readSource }) {
  const missing = { citation: 'missing', identity: null, line_text: null, occurrence: null, occurrences: null };
  const normalized = core.normalizeCitedPath(file);
  if (!normalized || !Number.isSafeInteger(line) || line <= 0 || typeof readSource !== 'function') return missing;
  let source;
  try { source = readSource(normalized); } catch { return missing; }
  if (Buffer.isBuffer(source)) source = source.toString('utf8');
  if (typeof source !== 'string' || Buffer.byteLength(source) > core.SOURCE_MAX_BYTES || source.includes('\0')) return missing;
  const lines = source.split('\n');
  if (source.endsWith('\n')) lines.pop();
  if (line > lines.length) return missing;
  const text = core.normalizeSourceLine(lines[line - 1]);
  if (!text || Buffer.byteLength(text) > 1024) return missing;
  if (typeof quotedText === 'string' && quotedText.length > 0 && core.normalizeSourceLine(quotedText) !== text)
    return { ...missing, citation: 'unmatched' };
  let ordinal = 0, count = 0;
  for (let index = 0; index < lines.length; index++) {
    if (core.normalizeSourceLine(lines[index]) !== text) continue;
    count++;
    if (index < line) ordinal++;
  }
  return { citation: 'resolved', line_text: text, occurrence: ordinal, occurrences: count,
    identity: core.lineIdentity({ path: normalized, lineText: text, ordinal }) };
}

test('resolveCitation matches the line-by-line reference on random and adversarial sources', () => {
  let seed = 20260501;
  const random = limit => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % limit; };
  const pick = list => list[random(list.length)];
  const pool = ['', ' ', '\t\t', 'a', ' a ', 'a\u00a0b', 'a  b', 'e\u0301', '\u00e9', 'x\r', '\r', '\u{1F600} x', 'lone\ud800',
    '\u2028', '\ufeff', '\u200b', '}', 'x'.repeat(1100), '\u00e9'.repeat(600), ' '.repeat(2000) + 'z', 'a\0b', 'a\u0001'];
  const paths = [...Array(12).fill('a.js'), './a.js', 'dir//a.js', 'a\\b', '../a.js', '/a.js', 'C:x', '', 'a\0'];
  const sources = () => {
    const lines = Array.from({ length: random(40) }, () => pick(pool));
    const joined = lines.map(text => text + pick(['\n', '\n', '\r\n'])).join('');
    const body = random(2) ? joined.slice(0, joined.length - 1) : joined;
    return pick([...Array(12).fill(body), Buffer.from(body), Buffer.from(body), null, 7, undefined]);
  };
  let resolved = 0, other = 0;
  for (let round = 0; round < 1500; round++) {
    const source = sources();
    const readSource = random(20) === 0 ? () => { throw Error('unreadable'); } : () => source;
    const length = typeof source === 'string' ? source.split('\n').length : 3;
    for (let line = -1; line <= length + 1; line++) {
      const cited = typeof source === 'string' ? source.split('\n')[line - 1] : '';
      const quotedText = pick([undefined, undefined, undefined, '', null, 7, cited, cited, ' ' + cited + ' \t', ' ' + cited + ' \t', cited + 'x', ' ']);
      const args = { path: pick(paths), line: pick([...Array(20).fill(line), 1.5, NaN, '1', Number.MAX_SAFE_INTEGER + 1]), quotedText, readSource };
      const expected = referenceCitation(args);
      assert.deepEqual(core.resolveCitation(args), expected);
      if (expected.citation === 'resolved') resolved++; else other++;
    }
  }
  assert.ok(resolved > 1000 && other > 1000, `resolved=${resolved} other=${other}`);
  const lineCount = Math.ceil(core.SOURCE_MAX_BYTES / 3);
  for (const text of ['x'.repeat(core.SOURCE_MAX_BYTES), 'x'.repeat(core.SOURCE_MAX_BYTES + 1), 'ab\n'.repeat(lineCount - 1), 'ab\n'.repeat(lineCount)]) {
    const args = { path: 'a.js', line: 1, readSource: () => text };
    assert.deepEqual(core.resolveCitation(args), referenceCitation(args));
  }
});

test('resolveCitation follows a reader whose answer changes between calls', () => {
  const answers = ['x\ny\nx\n', 'y\nx\nx\n', 'x\ny\nx\n', 'a\0\n', 'x\nx\nx\n', new Error('unreadable'), 'x\ny\nx\n'];
  let calls = 0;
  const readSource = () => { const answer = answers[calls++ % answers.length]; if (answer instanceof Error) throw answer; return answer; };
  const replay = Array.from({ length: answers.length }, () => ({ path: 'a.js', line: 3, readSource }));
  const seen = replay.map(args => core.resolveCitation(args));
  calls = 0;
  assert.deepEqual(seen, replay.map(args => referenceCitation(args)));
  assert.deepEqual(seen.map(result => [result.citation, result.occurrence, result.occurrences]),
    [['resolved', 2, 2], ['resolved', 2, 2], ['resolved', 2, 2], ['missing', null, null], ['resolved', 3, 3], ['missing', null, null], ['resolved', 2, 2]]);
});

test('resolveCitation normalizes each source line once per source, not once per citation', () => {
  const lines = Array.from({ length: 3000 }, (_, index) => `const value${index % 700} = ${index};  `);
  const source = lines.join('\n') + '\n', citations = 300;
  const readSource = () => source;
  const original = String.prototype.normalize;
  let normalizations = 0;
  String.prototype.normalize = function (...args) { normalizations++; return original.apply(this, args); };
  try {
    for (let index = 1; index <= citations; index++)
      assert.equal(core.resolveCitation({ path: 'big.js', line: index * 10, readSource }).citation, 'resolved');
  } finally { String.prototype.normalize = original; }
  assert.ok(normalizations <= lines.length + citations * 3, `normalizations=${normalizations}`);
});

const GRANT = { operator: 'operator', at: '2026-11-02T10:00:00.000Z', reason: 'one more round' };

test('validateReviewExtension accepts a well-formed value only above the per-PR cap', () => {
  for (const round of [4, 5]) assert.doesNotThrow(() => core.validateReviewExtension(GRANT, round));
  for (const round of [1, 2, 3]) {
    assert.doesNotThrow(() => core.validateReviewExtension(null, round));
    assert.doesNotThrow(() => core.validateReviewExtension(undefined, round));
    assert.throws(() => core.validateReviewExtension(GRANT, round), code('INVALID_RESULT'));
  }
  for (const round of [4, 5]) for (const missing of [null, undefined])
    assert.throws(() => core.validateReviewExtension(missing, round), code('INVALID_RESULT'));
});

test('validateReviewExtension refuses missing and extra keys, bad strings and an unparsable time', () => {
  const bad = [
    ...['operator', 'at', 'reason'].map(key => Object.fromEntries(Object.entries(GRANT).filter(([name]) => name !== key))),
    { ...GRANT, extra: 'x' }, [], 'text', 7,
    { ...GRANT, operator: '' }, { ...GRANT, operator: '   ' }, { ...GRANT, operator: 'o'.repeat(129) },
    { ...GRANT, reason: '' }, { ...GRANT, reason: 'r'.repeat(201) }, { ...GRANT, reason: 7 },
    { ...GRANT, operator: 'op\nerator' }, { ...GRANT, reason: 'one\u0000more' }, { ...GRANT, reason: 'one\u007fmore' },
    { ...GRANT, at: 'not a time' }, { ...GRANT, at: '2026-11-02T10:00:00Z' }, { ...GRANT, at: '2026-11-02T10:00:00.000+02:00' },
    { ...GRANT, at: '2026-13-45T10:00:00.000Z' }, { ...GRANT, at: '2026-02-30T10:00:00.000Z' }, { ...GRANT, at: '2026-11-02T24:00:00.000Z' }, { ...GRANT, at: 7 },
  ];
  for (const value of bad) assert.throws(() => core.validateReviewExtension(value, 4),
    error => error.code === 'INVALID_RESULT' && error.message === 'invalid review extension', JSON.stringify(value));
  assert.doesNotThrow(() => core.validateReviewExtension({ ...GRANT, operator: 'o'.repeat(128), reason: 'r'.repeat(200) }, 5));
});

test('normalizeResult echoes the extension of an extended round and adds no key to rounds 1 to 3', () => {
  for (const round of [4, 5]) assert.deepEqual(review(raw(), { round, scope: 'delta', extension: GRANT }).review_extension, GRANT);
  for (const round of [1, 2, 3]) {
    for (const extension of [undefined, null])
      assert.equal(Object.hasOwn(review(raw(), { round, scope: round === 1 ? 'full' : 'delta', extension }), 'review_extension'), false);
    assert.throws(() => review(raw(), { round, scope: round === 1 ? 'full' : 'delta', extension: GRANT }), code('INVALID_RESULT'));
  }
  for (const round of [4, 5]) for (const extension of [undefined, null, { ...GRANT, extra: 1 }])
    assert.throws(() => review(raw(), { round, scope: 'delta', extension }), code('INVALID_RESULT'));
  const model = { ...GRANT, operator: 'model-operator', reason: 'supplied by the model' };
  assert.deepEqual(review({ ...raw(), review_extension: model }, { round: 4, scope: 'delta', extension: GRANT }).review_extension, GRANT);
  assert.throws(() => review({ ...raw(), review_extension: model }, { round: 4, scope: 'delta' }), code('INVALID_RESULT'));
});

test('assemblePacket adds review_extension only for a non-null round extension', () => {
  const identity = { id: 'subject', repository: '/repo', pr: 1, head: 'h', base_commit: 'b', merge_base: 'm', base_tree: 't', ticket_set_digest: 'd' };
  const options = { subject: 'subject', identity, exactDiff: '', integrationBase: 'main', ticketSet: [], planAcceptance: [], priorFindings: [],
    round: { round: 1, scope: 'full' }, changeMetadata: {}, referenceDigest: 'a'.repeat(64) };
  const plain = core.assemblePacket(options);
  assert.equal(Object.hasOwn(plain, 'review_extension'), false);
  assert.deepEqual(core.assemblePacket({ ...options, round: { ...options.round, extension: null } }), plain);
  const extended = core.assemblePacket({ ...options, round: { round: 4, scope: 'delta', priorHead: 'p', extension: GRANT } });
  assert.deepEqual(extended.review_extension, GRANT);
  assert.deepEqual(Object.keys(extended).filter(key => !Object.hasOwn(plain, key)), ['review_extension']);
});

test('validateReviewExtension reads the slot: it demands an extension above the cap and refuses one on a portion', () => {
  assert.throws(() => core.validateReviewExtension(null, 4), code('INVALID_RESULT'));
  assert.throws(() => core.validateReviewExtension(GRANT, 3), code('INVALID_RESULT'));
  assert.doesNotThrow(() => core.validateReviewExtension(GRANT, 4));
  for (const missing of [null, undefined]) assert.doesNotThrow(() => core.validateReviewExtension(missing, null));
  assert.throws(() => core.validateReviewExtension(GRANT, null), error => error.code === 'INVALID_RESULT' && error.message === 'invalid review extension');
});

test('normalizeResult seals a host-authored review_slot and reads the extension rule from it', () => {
  const lineage = { scope: 'delta' };
  const slotted = review(raw(), { ...lineage, round: 6, slot: 2 });
  assert.equal(slotted.review_slot, 2);
  assert.equal(slotted.review_round, 6);
  assert.equal(Object.hasOwn(slotted, 'review_extension'), false);
  const portion = review(raw(), { ...lineage, round: 3, slot: null });
  assert.equal(Object.hasOwn(portion, 'review_slot'), true);
  assert.equal(portion.review_slot, null);
  assert.equal(review(raw(), { ...lineage, round: 5, slot: 4, extension: GRANT }).review_slot, 4);
  assert.throws(() => review(raw(), { ...lineage, round: 4, slot: 4 }), code('INVALID_RESULT'));
  assert.throws(() => review(raw(), { ...lineage, round: 3, slot: null, extension: GRANT }), code('INVALID_RESULT'));
  assert.throws(() => review(raw(), { ...lineage, round: 6, slot: 2, extension: GRANT }), code('INVALID_RESULT'));
  for (const slot of [0, 6, 1.5, -1, '2', NaN, Infinity])
    assert.throws(() => review(raw(), { ...lineage, round: 8, slot }), error => error.code === 'INVALID_RESULT' && error.message === 'invalid review slot', String(slot));
  assert.throws(() => review(raw(), { ...lineage, round: 2, slot: 3 }), error => error.code === 'INVALID_RESULT' && error.message === 'invalid review slot');
  const legacy = review(raw(), { ...lineage, round: 2 });
  assert.equal(Object.hasOwn(legacy, 'review_slot'), false);
  assert.equal(Object.hasOwn(review(raw(), { round: 1, scope: 'full', slot: undefined }), 'review_slot'), false);
});

test('a model answer cannot carry review_slot', () => {
  for (const slot of [1, null, 'x'])
    for (const options of [{}, { round: 2, scope: 'delta', slot: 1 }, { round: 2, scope: 'delta', slot: null }])
      assert.throws(() => review({ ...raw(), review_slot: slot }, options),
        error => error.code === 'INVALID_RESULT' && error.message === 'review_slot is reserved to the host');
});

test('assemblePacket emits review_slot only when the round carries one', () => {
  const identity = { id: 'subject', repository: '/repo', pr: 1, head: 'h', base_commit: 'b', merge_base: 'm', base_tree: 't', ticket_set_digest: 'd' };
  const options = { subject: 'subject', identity, exactDiff: '', integrationBase: 'main', ticketSet: [], planAcceptance: [], priorFindings: [],
    round: { round: 1, scope: 'full' }, changeMetadata: {}, referenceDigest: 'a'.repeat(64) };
  const plain = core.assemblePacket(options);
  assert.equal(Object.hasOwn(plain, 'review_slot'), false);
  assert.deepEqual(core.assemblePacket({ ...options, round: { ...options.round, slot: undefined } }), plain);
  const slotted = core.assemblePacket({ ...options, round: { round: 6, scope: 'delta', priorHead: 'p', slot: 2 } });
  assert.equal(slotted.review_slot, 2);
  assert.equal(slotted.review_round, 6);
  const portion = core.assemblePacket({ ...options, round: { round: 2, scope: 'delta', priorHead: 'p', slot: null } });
  assert.equal(Object.hasOwn(portion, 'review_slot'), true);
  assert.equal(portion.review_slot, null);
  assert.deepEqual(Object.keys(slotted).filter(key => !Object.hasOwn(plain, key)), ['review_slot']);
});

const decisionOf = (touches, changes) => ({ touches, changes });
const withDecision = decision => {
  const value = raw();
  value.findings[0].fix_ticket = { ...value.findings[0].fix_ticket, decision };
  return value;
};

test('fixDecision exports its closed vocabulary and accepts only the exact shape', () => {
  assert.deepEqual(core.FIX_DECISION_CHANGES, ['none', 'changed', 'unsure']);
  assert.equal(core.FIX_DECISION_TOUCHES, 16);
  const none = decisionOf([], 'none');
  const changed = decisionOf([{ adr: 'ADR-040', label: 'R-12' }], 'changed');
  assert.deepEqual(core.fixDecision(none), none);
  assert.deepEqual(core.fixDecision(changed), changed);
  const copy = core.fixDecision(changed);
  assert.notEqual(copy, changed);
  assert.notEqual(copy.touches, changed.touches);
  assert.notEqual(copy.touches[0], changed.touches[0]);
  copy.touches[0].adr = 'ADR-999'; copy.touches.push({ adr: 'ADR-1', label: 'D-1' }); copy.changes = 'none';
  assert.deepEqual(changed, decisionOf([{ adr: 'ADR-040', label: 'R-12' }], 'changed'));
  assert.equal(core.fixDecision(decisionOf(Array(16).fill({ adr: 'ADR-1', label: 'D-1' }), 'unsure')).touches.length, 16);
  assert.deepEqual(core.fixDecision(decisionOf([{ adr: 'ADR-7', label: 'REQ2-30' }], 'unsure')).touches, [{ adr: 'ADR-7', label: 'REQ2-30' }]);
});

test('fixDecision refuses every other value', () => {
  const entry = { adr: 'ADR-040', label: 'R-12' };
  const invalid = [undefined, null, 'none', 7, true, [], [entry],
    { ...decisionOf([], 'none'), extra: 1 }, { touches: [], changes: 'none', confidence: 'high' },
    decisionOf([], 'maybe'), decisionOf([], ''), decisionOf([], undefined), { touches: [] }, { changes: 'none' },
    decisionOf(undefined, 'none'), decisionOf(null, 'none'), decisionOf({}, 'none'), decisionOf('ADR-1', 'none'),
    decisionOf(Array(17).fill(entry), 'changed'),
    decisionOf([{ adr: 'adr-040', label: 'R-12' }], 'changed'), decisionOf([{ adr: 'ADR-04x', label: 'R-12' }], 'changed'),
    decisionOf([{ adr: 'ADR-', label: 'R-12' }], 'changed'), decisionOf([{ adr: 'ADR-040 ', label: 'R-12' }], 'changed'),
    decisionOf([{ adr: 'ADR-040\n', label: 'R-12' }], 'changed'), decisionOf([{ adr: 40, label: 'R-12' }], 'changed'),
    decisionOf([{ adr: 'ADR-040', label: 'r-1' }], 'changed'), decisionOf([{ adr: 'ADR-040', label: 'R1' }], 'changed'),
    decisionOf([{ adr: 'ADR-040', label: 'R-' }], 'changed'), decisionOf([{ adr: 'ADR-040', label: '1-R' }], 'changed'),
    decisionOf([{ adr: 'ADR-040', label: 'R-12\n' }], 'changed'), decisionOf([{ adr: 'ADR-040', label: 12 }], 'changed'),
    decisionOf([{ adr: 'ADR-040' }], 'changed'), decisionOf([{ label: 'R-12' }], 'changed'),
    decisionOf([{ ...entry, extra: true }], 'changed'), decisionOf([null], 'changed'), decisionOf(['ADR-040'], 'changed'),
    decisionOf([[entry]], 'changed')];
  for (const value of invalid) assert.equal(core.fixDecision(value), null, JSON.stringify(value));
});

test('a BLOCKER fix_ticket keeps a valid decision and loses a malformed one without losing its severity', () => {
  const decision = decisionOf([{ adr: 'ADR-040', label: 'R-12' }], 'changed');
  const sealed = review(withDecision(decision));
  assert.deepEqual(sealed.findings[0].fix_ticket.decision, decision);
  assert.equal(sealed.blocking_count, 1);
  assert.equal(sealed.demoted_for_evidence, 0);
  assert.deepEqual({ ...sealed.findings[0].fix_ticket, decision: undefined }, { ...raw().findings[0].fix_ticket, decision: undefined });
  const empty = review(withDecision(decisionOf([], 'none')));
  assert.deepEqual(empty.findings[0].fix_ticket.decision, decisionOf([], 'none'));
  for (const bad of [decisionOf([], 'maybe'), { touches: [], changes: 'none', extra: 1 }, 'none', [], null, 7,
    decisionOf([{ adr: 'adr-1', label: 'R-1' }], 'changed')]) {
    const result = review(withDecision(bad));
    assert.equal(result.findings[0].severity, 'BLOCKER', JSON.stringify(bad));
    assert.equal(result.blocking_count, 1);
    assert.equal(result.demoted_for_evidence, 0);
    assert.equal(Object.hasOwn(result.findings[0].fix_ticket, 'decision'), false, JSON.stringify(bad));
    assert.deepEqual(result.findings[0].fix_ticket, raw().findings[0].fix_ticket);
  }
  assert.equal(Object.hasOwn(review().findings[0].fix_ticket, 'decision'), false);
  assert.deepEqual(review().findings[0].fix_ticket, raw().findings[0].fix_ticket);
});

test('a sealed decision is a copy of the reviewer input, not the input itself', () => {
  const input = withDecision(decisionOf([{ adr: 'ADR-040', label: 'R-12' }], 'changed'));
  const sealed = review(input);
  input.findings[0].fix_ticket.decision.touches[0].label = 'R-99';
  assert.equal(sealed.findings[0].fix_ticket.decision.touches[0].label, 'R-12');
});

test('oneLine keeps identifiers and strips markup, controls and plan syntax', () => {
  assert.equal(core.oneLine('keep not_met, drop _word_ and __init__', 200), 'keep not_met, drop word and init');
  assert.equal(core.oneLine(' a\r\nb\u2028c\u0000d\u202ee\t`<[*"\\#]>`  f ', 200), 'a b c d e f');
  assert.equal(core.oneLine('##``**', 200), '');
});

test('oneLine bounds its result in UTF-8 bytes without splitting a code point', () => {
  assert.equal(core.oneLine('é'.repeat(5), 5), 'éé');
  assert.equal(core.oneLine('a😀b', 4), 'a');
  assert.equal(core.oneLine('a😀b', 5), 'a😀');
  assert.equal(core.oneLine('ab cd', 3), 'ab');
  assert.equal(core.oneLine('ab_cd', 3), 'ab');
});
