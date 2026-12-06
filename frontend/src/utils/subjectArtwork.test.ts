import test from 'node:test';
import assert from 'node:assert/strict';
import { detectSubjectDomain } from './subjectDomain';

test('detectSubjectDomain classifies all five academic disciplines accurately', () => {
  assert.equal(
    detectSubjectDomain({ workspaceName: 'CS701 · Operating Systems & Algorithms' }),
    'computer_science',
  );
  assert.equal(
    detectSubjectDomain({ workspaceName: 'MATH 312 · Linear Algebra & Topology' }),
    'mathematics',
  );
  assert.equal(
    detectSubjectDomain({ workspaceName: 'PHYS 401 · Quantum Mechanics' }),
    'physics_astronomy',
  );
  assert.equal(
    detectSubjectDomain({ workspaceName: 'BIO 210 · Molecular Genetics & DNA' }),
    'biology_medicine',
  );
  assert.equal(
    detectSubjectDomain({ workspaceName: 'HIST 204 · Modern Political Philosophy' }),
    'history_humanities',
  );
});

test('detectSubjectDomain infers subject from source filenames with underscores/dots', () => {
  assert.equal(
    detectSubjectDomain({
      workspaceName: 'My Personal Notes',
      sources: [{ filename: 'Lecture_04_Thermodynamics_Optics.pdf' }],
    }),
    'physics_astronomy',
  );
});

test('detectSubjectDomain falls back cleanly to general_atelier for unknown subjects', () => {
  assert.equal(
    detectSubjectDomain({
      workspaceName: 'Autumn 2026 Reading Folder',
      sources: [{ filename: 'Scan_001.pdf' }],
    }),
    'general_atelier',
  );
});
