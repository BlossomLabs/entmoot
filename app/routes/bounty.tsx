// Bounty (spec §6 screen 7): the pool backing reviewer attestations, what it pays for, filing a claim from the
// connected wallet, and the claims on the picked release. Pool and claims come from Entmoot's index (not yet
// proven); the release and the security contact are read verified; the pool contract decides every claim.
import { useState } from 'react';
import type { Hex } from 'viem';
import ClaimForm from '../components/bounty/ClaimForm';
import ClaimList from '../components/bounty/ClaimList';
import CoverageRules from '../components/bounty/CoverageRules';
import PoolSummary from '../components/bounty/PoolSummary';
import { WalletProvider } from '../lib/wallet';

export function meta() {
  return [{ title: 'Bounty · Entmoot' }];
}

export default function Bounty() {
  const [contenthash, setContenthash] = useState<Hex>();
  return (
    <div className="flex flex-col gap-7">
      <div className="flex max-w-3xl flex-col gap-2.5">
        <h1 className="m-0 text-[40px] font-bold leading-tight">Bug bounty for reviewed releases</h1>
        <p className="m-0 text-[17px] leading-relaxed">
          Found a problem in a release that an approved reviewer called good to go? The bounty pool pays for it, if a careful reviewer could have
          caught it on the day of the review. Funded by DAppNode and Blossom Labs, who decide each claim.
        </p>
      </div>
      <div className="flex flex-wrap items-start gap-6">
        <div className="flex min-w-0 flex-[1_1_300px] flex-col gap-6">
          <PoolSummary />
        </div>
        <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-6">
          <CoverageRules />
        </div>
      </div>
      <WalletProvider>
        <ClaimForm onRelease={setContenthash} />
      </WalletProvider>
      <ClaimList contenthash={contenthash} />
    </div>
  );
}
