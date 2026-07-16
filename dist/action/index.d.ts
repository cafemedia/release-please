import { GitHubCreateOptions } from '../src/github-api';
import { CreatedRelease } from '../src/manifest';
import { PullRequest } from '../src/pull-request';
/** Run release-please using GitHub Action inputs and outputs. */
export declare function main(fetchOverride?: GitHubCreateOptions['fetch']): Promise<void>;
/** Emit release outputs compatible with release-please-action v4. */
export declare function outputReleases(releases: (CreatedRelease | undefined)[]): void;
/** Emit pull request outputs compatible with release-please-action v4. */
export declare function outputPullRequests(pullRequests: (PullRequest | undefined)[]): void;
