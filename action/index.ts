// Copyright 2023 Google LLC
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
import {GitHub} from '../src/github';
import {GitHubCreateOptions} from '../src/github-api';
import {CreatedRelease, Manifest} from '../src/manifest';
import {PullRequest} from '../src/pull-request';
import packageJson = require('../package.json');

const DEFAULT_CONFIG_FILE = 'release-please-config.json';
const DEFAULT_MANIFEST_FILE = '.release-please-manifest.json';
const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
const DEFAULT_GITHUB_GRAPHQL_URL = 'https://api.github.com';
const DEFAULT_GITHUB_SERVER_URL = 'https://github.com';
const VERSION = packageJson.version;

interface Proxy {
  host: string;
  port: number;
}

interface ActionInputs {
  token: string;
  repoUrl: string;
  releaseType?: string;
  path?: string;
  githubApiUrl: string;
  githubGraphqlUrl: string;
  configFile?: string;
  manifestFile?: string;
  proxyServer?: string;
  targetBranch?: string;
  skipGitHubRelease?: boolean;
  skipGitHubPullRequest?: boolean;
  skipLabeling?: boolean;
  fork?: boolean;
  includeComponentInTag?: boolean;
  changelogHost: string;
  versioningStrategy?: string;
  releaseAs?: string;
}

function parseInputs(): ActionInputs {
  return {
    token: core.getInput('token', {required: true}),
    releaseType: getOptionalInput('release-type'),
    path: getOptionalInput('path'),
    repoUrl: core.getInput('repo-url') || process.env.GITHUB_REPOSITORY || '',
    targetBranch: getOptionalInput('target-branch'),
    configFile: core.getInput('config-file') || DEFAULT_CONFIG_FILE,
    manifestFile: core.getInput('manifest-file') || DEFAULT_MANIFEST_FILE,
    githubApiUrl: core.getInput('github-api-url') || DEFAULT_GITHUB_API_URL,
    githubGraphqlUrl:
      (core.getInput('github-graphql-url') || '').replace(/\/graphql$/, '') ||
      DEFAULT_GITHUB_GRAPHQL_URL,
    proxyServer: getOptionalInput('proxy-server'),
    skipGitHubRelease: getOptionalBooleanInput('skip-github-release'),
    skipGitHubPullRequest: getOptionalBooleanInput('skip-github-pull-request'),
    skipLabeling: getOptionalBooleanInput('skip-labeling'),
    fork: getOptionalBooleanInput('fork'),
    includeComponentInTag: getOptionalBooleanInput('include-component-in-tag'),
    changelogHost: core.getInput('changelog-host') || DEFAULT_GITHUB_SERVER_URL,
    versioningStrategy: getOptionalInput('versioning-strategy'),
    releaseAs: getOptionalInput('release-as'),
  };
}

function getOptionalInput(name: string): string | undefined {
  return core.getInput(name) || undefined;
}

function getOptionalBooleanInput(name: string): boolean | undefined {
  const value = core.getInput(name);
  if (!value) {
    return undefined;
  }
  return core.getBooleanInput(name);
}

function loadOrBuildManifest(
  github: GitHub,
  inputs: ActionInputs
): Promise<Manifest> {
  if (inputs.releaseType) {
    core.debug('Building manifest from config');
    return Manifest.fromConfig(
      github,
      github.repository.defaultBranch,
      {
        releaseType: inputs.releaseType,
        includeComponentInTag: inputs.includeComponentInTag,
        changelogHost: inputs.changelogHost,
        versioning: inputs.versioningStrategy,
        releaseAs: inputs.releaseAs,
      },
      {
        fork: inputs.fork,
        skipLabeling: inputs.skipLabeling,
      },
      inputs.path
    );
  }

  const manifestOverrides =
    inputs.fork || inputs.skipLabeling
      ? {
          fork: inputs.fork,
          skipLabeling: inputs.skipLabeling,
        }
      : {};
  core.debug('Loading manifest from config file');
  return Manifest.fromManifest(
    github,
    github.repository.defaultBranch,
    inputs.configFile,
    inputs.manifestFile,
    manifestOverrides
  ).then(manifest => {
    if (
      inputs.changelogHost &&
      inputs.changelogHost !== DEFAULT_GITHUB_SERVER_URL
    ) {
      core.debug(`Overriding changelogHost to: ${inputs.changelogHost}`);
      for (const path in manifest.repositoryConfig) {
        manifest.repositoryConfig[path].changelogHost = inputs.changelogHost;
      }
    }
    return manifest;
  });
}

/** Run release-please using GitHub Action inputs and outputs. */
export async function main(
  fetchOverride?: GitHubCreateOptions['fetch']
): Promise<void> {
  core.info(`Running release-please version: ${VERSION}`);
  const inputs = parseInputs();
  const github = await getGitHubInstance(inputs, fetchOverride);

  if (!inputs.skipGitHubRelease) {
    const manifest = await loadOrBuildManifest(github, inputs);
    core.debug('Creating releases');
    outputReleases(await manifest.createReleases());
  }

  if (!inputs.skipGitHubPullRequest) {
    const manifest = await loadOrBuildManifest(github, inputs);
    core.debug('Creating pull requests');
    outputPullRequests(await manifest.createPullRequests());
  }
}

function getGitHubInstance(
  inputs: ActionInputs,
  fetchOverride?: GitHubCreateOptions['fetch']
): Promise<GitHub> {
  const [owner, repo] = inputs.repoUrl.split('/');
  let proxy: Proxy | undefined;
  if (inputs.proxyServer) {
    const [host, port] = inputs.proxyServer.split(':');
    proxy = {host, port: parseInt(port)};
  }

  return GitHub.create({
    proxy,
    owner,
    repo,
    apiUrl: inputs.githubApiUrl,
    graphqlUrl: inputs.githubGraphqlUrl,
    token: inputs.token,
    defaultBranch: inputs.targetBranch,
    fetch: fetchOverride,
  });
}

function setPathOutput(path: string, key: string, value: unknown): void {
  core.setOutput(path === '.' ? key : `${path}--${key}`, value);
}

/** Emit release outputs compatible with release-please-action v4. */
export function outputReleases(releases: (CreatedRelease | undefined)[]): void {
  const createdReleases = releases.filter(
    (release): release is CreatedRelease => release !== undefined
  );
  const pathsReleased: string[] = [];
  core.setOutput('releases_created', createdReleases.length > 0);

  for (const release of createdReleases) {
    const path = release.path || '.';
    pathsReleased.push(path);
    setPathOutput(path, 'release_created', true);

    for (const [rawKey, value] of Object.entries(release)) {
      let key = rawKey;
      if (key === 'tagName') key = 'tag_name';
      if (key === 'uploadUrl') key = 'upload_url';
      if (key === 'notes') key = 'body';
      if (key === 'url') key = 'html_url';
      setPathOutput(path, key, value);
    }
  }

  core.setOutput('paths_released', JSON.stringify(pathsReleased));
}

/** Emit pull request outputs compatible with release-please-action v4. */
export function outputPullRequests(
  pullRequests: (PullRequest | undefined)[]
): void {
  const createdPullRequests = pullRequests.filter(
    (pullRequest): pullRequest is PullRequest => pullRequest !== undefined
  );
  core.setOutput('prs_created', createdPullRequests.length > 0);
  if (createdPullRequests.length > 0) {
    core.setOutput('pr', createdPullRequests[0]);
    core.setOutput('prs', JSON.stringify(createdPullRequests));
  }
}

if (require.main === module) {
  main().catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    core.setFailed(`release-please failed: ${message}`);
  });
}
