import { logger } from '../src/util/code-suggester/logger';
import { Octokit } from '@octokit/rest';
declare const octokit: Octokit;
/**
 * setup tests
 */
declare function setup(): void;
export { logger, octokit, setup };
