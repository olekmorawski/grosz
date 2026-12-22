// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// The hub side of a BTC ↔ stablecoin atomic swap: the lock, the contract that claims it with the payer's signature, and a
// venue with one price. Test doubles without constructors, placed where the real contracts live.

interface ICoin {
    function transfer(address, uint256) external returns (bool);
    function transferFrom(address, address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
    function mint(address, uint256) external;
}

/// HTLCErc20: money locked for whoever signs with the claim key and knows the preimage, back to the sender after the timelock.
contract SimHtlc {
    bytes32 private constant REDEEM = keccak256(
        "Redeem(bytes32 preimage,uint256 amount,address token,address sender,uint256 timelock,address caller,address destination,address sweepToken,uint256 minAmountOut,bytes32 callsHash)"
    );
    /// 0 none, 1 open, 2 redeemed, 3 refunded.
    mapping(bytes32 => uint8) public swaps;

    event SwapCreated(bytes32 indexed preimageHash, bytes32 indexed key, uint256 amount, address token, address claimAddress, address sender, uint256 timelock);
    event SwapRedeemed(bytes32 indexed preimageHash, bytes32 indexed key, bytes32 preimage);
    event SwapRefunded(bytes32 indexed preimageHash, bytes32 indexed key);

    function create(bytes32 preimageHash, uint256 amount, address token, address claimAddress, uint256 timelock) external {
        bytes32 key = _key(preimageHash, amount, token, msg.sender, claimAddress, timelock);
        require(swaps[key] == 0 && amount != 0 && timelock > block.timestamp, "create");
        swaps[key] = 1;
        ICoin(token).transferFrom(msg.sender, address(this), amount);
        emit SwapCreated(preimageHash, key, amount, token, claimAddress, msg.sender, timelock);
    }

    function isActive(bytes32 preimageHash, uint256 amount, address token, address sender, address claimAddress, uint256 timelock)
        external view returns (bool)
    {
        return swaps[_key(preimageHash, amount, token, sender, claimAddress, timelock)] == 1;
    }

    struct Redeem {
        bytes32 preimage;
        uint256 amount;
        address token;
        address sender;
        uint256 timelock;
        address destination;
        address sweepToken;
        uint256 minAmountOut;
        bytes32 callsHash;
    }

    /// The caller is part of what the claim key signed; an unexpired lock is not required.
    function redeem(Redeem calldata d, uint8 v, bytes32 r, bytes32 s) external {
        bytes32 domain = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("HTLCErc20"), keccak256("7"), block.chainid, address(this)
        ));
        bytes32 message = keccak256(abi.encode(
            REDEEM, d.preimage, d.amount, d.token, d.sender, d.timelock, msg.sender, d.destination, d.sweepToken, d.minAmountOut, d.callsHash
        ));
        address claimer = ecrecover(keccak256(abi.encodePacked("\x19\x01", domain, message)), v, r, s);
        bytes32 hash = sha256(abi.encodePacked(d.preimage));
        bytes32 key = _key(hash, d.amount, d.token, d.sender, claimer, d.timelock);
        require(swaps[key] == 1, "SwapNotFound");
        swaps[key] = 2;
        ICoin(d.token).transfer(msg.sender, d.amount);
        emit SwapRedeemed(hash, key, d.preimage);
    }

    function refund(bytes32 preimageHash, uint256 amount, address token, address claimAddress, uint256 timelock) external {
        bytes32 key = _key(preimageHash, amount, token, msg.sender, claimAddress, timelock);
        require(swaps[key] == 1 && block.timestamp >= timelock, "refund");
        swaps[key] = 3;
        ICoin(token).transfer(msg.sender, amount);
        emit SwapRefunded(preimageHash, key);
    }

    function _key(bytes32 h, uint256 amount, address token, address sender, address claimer, uint256 timelock) private pure returns (bytes32) {
        return keccak256(abi.encode(h, amount, token, sender, claimer, timelock));
    }
}

/// HTLCCoordinator: redeems to itself, runs the calls the claim key signed, sends what is left to the signed destination.
contract SimCoordinator {
    struct Call {
        address target;
        uint256 value;
        bytes callData;
    }

    SimHtlc public htlc;

    function init(SimHtlc h) external {
        htlc = h;
    }

    function redeemAndExecute(
        bytes32 preimage, uint256 amount, address token, address htlcSender, uint256 timelock, Call[] calldata calls,
        address sweepToken, uint256 minAmountOut, address destination, uint8 v, bytes32 r, bytes32 s
    ) external payable {
        htlc.redeem(
            SimHtlc.Redeem(preimage, amount, token, htlcSender, timelock, destination, sweepToken, minAmountOut, keccak256(abi.encode(calls))),
            v, r, s
        );
        for (uint256 i; i < calls.length; ++i) {
            require(calls[i].target != address(htlc), "target");
            (bool ok, bytes memory why) = calls[i].target.call{value: calls[i].value}(calls[i].callData);
            if (!ok) assembly { revert(add(why, 32), mload(why)) }
        }
        uint256 left = ICoin(sweepToken).balanceOf(address(this));
        require(left >= minAmountOut, "InsufficientAmountOut");
        if (left != 0) ICoin(sweepToken).transfer(destination, left);
    }
}

/// Quoter, swap router and universal router of one pair at one price (the same code at all three addresses).
contract SimBtcDex {
    /// Stablecoin base units for `unit` base units of the lock token.
    uint256 public rate;
    uint256 public unit;

    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function set(uint256 r, uint256 u) external {
        (rate, unit) = (r, u);
    }

    function quoteExactInput(bytes calldata, uint256 amountIn) public view returns (uint256, uint160[] memory, uint32[] memory, uint256) {
        return (amountIn * rate / unit, new uint160[](0), new uint32[](0), 0);
    }

    function quoteExactOutput(bytes calldata, uint256 amountOut) external view returns (uint256, uint160[] memory, uint32[] memory, uint256) {
        return ((amountOut * unit + rate - 1) / rate, new uint160[](0), new uint32[](0), 0);
    }

    /// SwapRouter02.
    function exactInput(ExactInputParams calldata p) external payable returns (uint256 out) {
        ICoin(address(bytes20(p.path[:20]))).transferFrom(msg.sender, address(this), p.amountIn);
        out = p.amountIn * rate / unit;
        require(out >= p.amountOutMinimum, "Too little received");
        ICoin(address(bytes20(p.path[p.path.length - 20:]))).mint(p.recipient, out);
    }

    /// Universal Router: swap, pay a portion, sweep. The input token has been transferred here before.
    function execute(bytes calldata commands, bytes[] calldata inputs) external payable {
        for (uint256 i; i < commands.length; ++i) {
            bytes1 c = commands[i];
            if (c == 0x00) {
                (address to, uint256 amountIn, uint256 min, bytes memory path,) = abi.decode(inputs[i], (address, uint256, uint256, bytes, bool));
                address tokenIn;
                address tokenOut;
                assembly {
                    tokenIn := shr(96, mload(add(path, 32)))
                    tokenOut := shr(96, mload(add(add(path, 12), mload(path))))
                }
                require(ICoin(tokenIn).balanceOf(address(this)) >= amountIn, "balance");
                ICoin(tokenIn).transfer(address(0xdead), amountIn);
                uint256 out = amountIn * rate / unit;
                require(out >= min, "V3TooLittleReceived");
                ICoin(tokenOut).mint(to == address(2) ? address(this) : to, out);
            } else {
                (address token, address to, uint256 n) = abi.decode(inputs[i], (address, address, uint256));
                uint256 has = ICoin(token).balanceOf(address(this));
                if (c == 0x06) {
                    ICoin(token).transfer(to, has * n / 10_000);
                } else {
                    require(c == 0x04 && has >= n, "command");
                    ICoin(token).transfer(to, has);
                }
            }
        }
    }
}
