// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import * as core from '@actions/core';
import {spawnSync} from 'child_process';
import {cpSync, mkdtempSync, readFileSync, rmSync} from 'fs';
import {afterEach, beforeEach, describe, it} from 'mocha';
import {tmpdir} from 'os';
import {join, resolve} from 'path';
import * as sinon from 'sinon';
import {outputPullRequests, outputReleases} from '../action';
import {VERSION as CORE_VERSION} from '../src';
import {VERSION} from '../src/package-version';
import {CreatedRelease} from '../src/manifest';
import {PullRequest} from '../src/pull-request';

const sandbox = sinon.createSandbox();

describe('GitHub Action output compatibility', () => {
  let setOutput: sinon.SinonStub;

  beforeEach(() => {
    setOutput = sandbox.stub(core, 'setOutput');
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('exports the bundled version through the public API', () => {
    sinon.assert.match(VERSION, CORE_VERSION);
  });

  it('runs the bundle from a nested GitHub Actions checkout', () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), 'release-please-action-'));
    try {
      const actionRoot = join(
        temporaryRoot,
        '_actions',
        'cafemedia',
        'release-please',
        'commit-sha'
      );
      const nestedDist = join(actionRoot, 'dist');
      cpSync(resolve('dist'), nestedDist, {recursive: true});

      const result = spawnSync(
        process.execPath,
        [join(nestedDist, 'index.js')],
        {
          cwd: temporaryRoot,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_REPOSITORY: 'cafemedia/release-please',
            INPUT_TOKEN: 'test-token',
            'INPUT_TARGET-BRANCH': 'main',
            'INPUT_SKIP-GITHUB-RELEASE': 'true',
            'INPUT_SKIP-GITHUB-PULL-REQUEST': 'true',
          },
        }
      );

      if (result.status !== 0) {
        throw new Error(
          `nested action exited with ${result.status}: ${result.stdout}${result.stderr}`
        );
      }
    } finally {
      rmSync(temporaryRoot, {recursive: true, force: true});
    }
  });

  it('does not load package metadata from outside the action bundle', () => {
    const bundle = readFileSync(resolve('dist/index.js'), 'utf8');
    if (bundle.includes('eval("require")("../../package.json")')) {
      throw new Error(
        'action bundle contains a runtime lookup for ../../package.json'
      );
    }
  });

  it('emits release-please-action v4 outputs for component releases', () => {
    const release: CreatedRelease = {
      id: 123,
      path: 'apps/example',
      version: '1.2.3',
      major: 1,
      minor: 2,
      patch: 3,
      prNumber: 42,
      tagName: 'example-v1.2.3',
      sha: 'abc123',
      notes: 'release notes',
      url: 'https://github.example/releases/123',
      uploadUrl: 'https://uploads.github.example/releases/123',
    };

    outputReleases([undefined, release]);

    sinon.assert.calledWith(setOutput, 'releases_created', true);
    sinon.assert.calledWith(setOutput, 'apps/example--release_created', true);
    sinon.assert.calledWith(
      setOutput,
      'apps/example--tag_name',
      release.tagName
    );
    sinon.assert.calledWith(
      setOutput,
      'apps/example--upload_url',
      release.uploadUrl
    );
    sinon.assert.calledWith(setOutput, 'apps/example--body', release.notes);
    sinon.assert.calledWith(setOutput, 'apps/example--html_url', release.url);
    sinon.assert.calledWith(
      setOutput,
      'paths_released',
      JSON.stringify(['apps/example'])
    );
  });

  it('emits unprefixed outputs for a root release', () => {
    outputReleases([
      {
        id: 123,
        path: '.',
        version: '1.2.3',
        major: 1,
        minor: 2,
        patch: 3,
        prNumber: 42,
        tagName: 'v1.2.3',
        sha: 'abc123',
        url: 'https://github.example/releases/123',
      },
    ]);

    sinon.assert.calledWith(setOutput, 'release_created', true);
    sinon.assert.calledWith(setOutput, 'tag_name', 'v1.2.3');
  });

  it('emits release-please-action v4 pull request outputs', () => {
    const pullRequest: PullRequest = {
      headBranchName: 'release-please--branches--main',
      baseBranchName: 'main',
      number: 42,
      title: 'chore: release main',
      body: 'release body',
      labels: ['autorelease: pending'],
      files: ['CHANGELOG.md'],
    };

    outputPullRequests([undefined, pullRequest]);

    sinon.assert.calledWith(setOutput, 'prs_created', true);
    sinon.assert.calledWith(setOutput, 'pr', pullRequest);
    sinon.assert.calledWith(setOutput, 'prs', JSON.stringify([pullRequest]));
  });
});
