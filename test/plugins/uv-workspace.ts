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

import {expect} from 'chai';
import {afterEach, beforeEach, describe, it} from 'mocha';
import * as sinon from 'sinon';
import {Commit} from '../../src/commit';
import {GitHub} from '../../src/github';
import {RepositoryConfig} from '../../src/manifest';
import {UvWorkspace} from '../../src/plugins/uv-workspace';
import {Version} from '../../src/version';
import {TagName} from '../../src/util/tag-name';
import {buildGitHubFileRaw, stubFilesFromFixtures} from '../helpers';

const sandbox = sinon.createSandbox();
const fixturesPath = './test/fixtures/plugins/uv-workspace';
const fixtureFiles = [
  'pyproject.toml',
  'apps/deployable/pyproject.toml',
  'apps/direct/pyproject.toml',
  'apps/dev-consumer/pyproject.toml',
  'apps/unaffected/pyproject.toml',
  'packages/middle/pyproject.toml',
  'packages/core/pyproject.toml',
];
const repositoryConfig: RepositoryConfig = {
  'apps/deployable': {releaseType: 'simple'},
  'apps/direct': {releaseType: 'simple'},
  'apps/dev-consumer': {releaseType: 'simple'},
  'apps/unaffected': {releaseType: 'simple'},
};

describe('UvWorkspace plugin', () => {
  let github: GitHub;
  let plugin: UvWorkspace;

  beforeEach(async () => {
    github = await GitHub.create({
      owner: 'example',
      repo: 'uv-workspace',
      defaultBranch: 'main',
    });
    plugin = new UvWorkspace(github, 'main', repositoryConfig);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('fans direct and transitive dependency commits out to consumers', async () => {
    stubFilesFromFixtures({
      sandbox,
      github,
      fixturePath: fixturesPath,
      files: fixtureFiles,
      flatten: false,
      targetBranch: 'main',
    });
    const coreCommit = buildCommit('core', 'packages/core/src/core.py');
    const directCommit = buildCommit('direct', 'apps/direct/src/direct.py');
    const middleCommit = buildCommit('middle', 'packages/middle/src/middle.py');
    const allCommits = [coreCommit, directCommit, middleCommit];
    const commitsByPath: Record<string, Commit[]> = {
      'apps/deployable': [],
      'apps/direct': [directCommit],
      'apps/dev-consumer': [],
      'apps/unaffected': [],
    };

    await plugin.preconfigure({}, commitsByPath, {}, allCommits);

    expect(commitShas(commitsByPath['apps/deployable'])).to.eql([
      coreCommit.sha,
      middleCommit.sha,
    ]);
    expect(commitShas(commitsByPath['apps/direct'])).to.eql([
      coreCommit.sha,
      directCommit.sha,
    ]);
    expect(commitShas(commitsByPath['apps/dev-consumer'])).to.eql([
      coreCommit.sha,
    ]);
    expect(commitsByPath['apps/unaffected']).to.be.empty;
  });

  it('does not replay dependency commits from before a consumer release', async () => {
    stubFilesFromFixtures({
      sandbox,
      github,
      fixturePath: fixturesPath,
      files: fixtureFiles,
      flatten: false,
      targetBranch: 'main',
    });
    const newCoreCommit = buildCommit('new-core', 'packages/core/src/new.py');
    const releaseCommit = buildCommit(
      'deployable-release',
      'apps/deployable/CHANGELOG.md'
    );
    const oldCoreCommit = buildCommit('old-core', 'packages/core/src/old.py');
    const allCommits = [newCoreCommit, releaseCommit, oldCoreCommit];
    const commitsByPath: Record<string, Commit[]> = {
      'apps/deployable': [],
      'apps/direct': [],
      'apps/dev-consumer': [],
      'apps/unaffected': [],
    };

    await plugin.preconfigure(
      {},
      commitsByPath,
      {
        'apps/deployable': {
          tag: new TagName(Version.parse('1.0.0'), 'deployable-app'),
          sha: releaseCommit.sha,
          notes: '',
        },
      },
      allCommits
    );

    expect(commitShas(commitsByPath['apps/deployable'])).to.eql([
      newCoreCommit.sha,
    ]);
    expect(commitShas(commitsByPath['apps/direct'])).to.eql([
      newCoreCommit.sha,
      oldCoreCommit.sha,
    ]);
  });

  it('resolves member globs and exclusions', async () => {
    stubFilesFromFixtures({
      sandbox,
      github,
      fixturePath: fixturesPath,
      files: fixtureFiles.slice(1),
      inlineFiles: [
        [
          'pyproject.toml',
          [
            '[project]',
            'name = "workspace-root"',
            'version = "0.0.0"',
            '',
            '[tool.uv]',
            'package = false',
            '',
            '[tool.uv.workspace]',
            'members = ["apps/*", "packages/*"]',
            'exclude = ["apps/unaffected"]',
          ].join('\n'),
        ],
      ],
      flatten: false,
      targetBranch: 'main',
    });
    sandbox
      .stub(github, 'findFilesByGlobAndRef')
      .withArgs('apps/*/pyproject.toml', 'main')
      .resolves([
        'apps/deployable/pyproject.toml',
        'apps/direct/pyproject.toml',
        'apps/dev-consumer/pyproject.toml',
        'apps/unaffected/pyproject.toml',
      ])
      .withArgs('packages/*/pyproject.toml', 'main')
      .resolves([
        'packages/core/pyproject.toml',
        'packages/middle/pyproject.toml',
      ]);
    const coreCommit = buildCommit('core', 'packages/core/src/core.py');
    const commitsByPath: Record<string, Commit[]> = {
      'apps/deployable': [],
      'apps/direct': [],
      'apps/dev-consumer': [],
      'apps/unaffected': [],
    };

    await plugin.preconfigure({}, commitsByPath, {}, [coreCommit]);

    expect(commitsByPath['apps/deployable']).to.have.length(1);
    expect(commitsByPath['apps/unaffected']).to.be.empty;
  });

  it('does nothing when the root project is not a uv workspace', async () => {
    sandbox
      .stub(github, 'getFileContentsOnBranch')
      .withArgs('pyproject.toml', 'main')
      .resolves(
        buildGitHubFileRaw(
          '[project]\nname = "standalone"\nversion = "1.0.0"\n'
        )
      );
    const commit = buildCommit('standalone', 'src/standalone.py');
    const commitsByPath = {'apps/deployable': []};

    await plugin.preconfigure({}, commitsByPath, {}, [commit]);

    expect(commitsByPath['apps/deployable']).to.be.empty;
  });
});

function buildCommit(sha: string, file: string): Commit {
  return {
    sha,
    message: `fix: update ${sha}`,
    files: [file],
  };
}

function commitShas(commits: Commit[]): string[] {
  return commits.map(commit => commit.sha);
}
