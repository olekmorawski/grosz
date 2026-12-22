// The two contracts only these stories need, compiled once per process: the public ERC-5564 announcer and the kind of
// hot wallet an exchange pays out from.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Abi, Hex } from 'viem'

const SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
contract Announcer {
    event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata);
    function announce(uint256 schemeId, address stealthAddress, bytes memory ephemeralPubKey, bytes memory metadata) external {
        emit Announcement(schemeId, stealthAddress, msg.sender, ephemeralPubKey, metadata);
    }
}
contract HotWallet {
    receive() external payable {}
    function withdraw(address token, address to, uint256 amount) external {
        (bool ok,) = token == address(0) ? to.call{value: amount}("") : token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        require(ok, "withdrawal failed");
    }
}
`
type Contract = { abi: Abi; code: Hex }
let made: Record<'Announcer' | 'HotWallet', Contract> | undefined

export function contracts(dir: string): NonNullable<typeof made> {
  if (made) return made
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'More.sol'), SOURCE)
  execFileSync('forge', ['build', '--root', dir, '--contracts', dir, '--out', join(dir, 'out'), '--cache-path', join(dir, 'cache'), '--use', '0.8.28', '--evm-version', 'paris'], { stdio: 'ignore' })
  const one = (name: string): Contract => {
    const a = JSON.parse(readFileSync(join(dir, 'out', 'More.sol', `${name}.json`), 'utf8'))
    return { abi: a.abi, code: a.deployedBytecode.object }
  }
  return (made = { Announcer: one('Announcer'), HotWallet: one('HotWallet') })
}
