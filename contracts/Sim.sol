// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// The simulated on-chain world. None of these contracts has immutables or a constructor, so the simulator can place the
// code at the address the real contract has. They are test doubles: anyone can mint, nothing here is safe for real use.

/// USDC/USDT stand-in: 7-bit surface of Circle's FiatToken v2.2 that payment products use.
contract SimToken {
    string public name;
    string public symbol;
    uint8 public decimals;
    /// USDT style: transfers return nothing.
    bool public silent;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => bool) public isBlacklisted;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;
    mapping(address => uint256) public nonces;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);

    bytes32 public constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 public constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 public constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    function init(string calldata n, string calldata s, uint8 d, bool quiet) external {
        (name, symbol, decimals, silent) = (n, s, d, quiet);
    }

    function version() external pure returns (string memory) {
        return "2";
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function burn(uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        emit Transfer(msg.sender, address(0), amount);
    }

    function setBlacklisted(address who, bool on) external {
        isBlacklisted[who] = on;
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        _answer();
    }

    function transfer(address to, uint256 amount) external {
        _move(msg.sender, to, amount);
        _answer();
    }

    function transferFrom(address from, address to, uint256 amount) external {
        uint256 left = allowance[from][msg.sender];
        require(left >= amount, "ERC20: transfer amount exceeds allowance");
        if (left != type(uint256).max) allowance[from][msg.sender] = left - amount;
        _move(from, to, amount);
        _answer();
    }

    function _answer() private view {
        if (silent) return;
        assembly {
            mstore(0, 1)
            return(0, 32)
        }
    }

    function _move(address from, address to, uint256 amount) private {
        require(to != address(0), "ERC20: transfer to the zero address");
        require(!isBlacklisted[from] && !isBlacklisted[to], "Blacklistable: account is blacklisted");
        require(balanceOf[from] >= amount, "ERC20: transfer amount exceeds balance");
        unchecked {
            balanceOf[from] -= amount;
        }
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256("2"),
                block.chainid,
                address(this)
            )
        );
    }

    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
    {
        require(block.timestamp <= deadline, "FiatTokenV2: permit is expired");
        bytes32 h = keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, nonces[owner]++, deadline));
        _signed(owner, h, v, r, s);
        allowance[owner][spender] = value;
        emit Approval(owner, spender, value);
    }

    function transferWithAuthorization(
        address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s
    ) public {
        _authorized(TRANSFER_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce, v, r, s);
    }

    function transferWithAuthorization(
        address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes calldata sig
    ) external {
        (uint8 v, bytes32 r, bytes32 s) = _split(sig);
        transferWithAuthorization(from, to, value, validAfter, validBefore, nonce, v, r, s);
    }

    function receiveWithAuthorization(
        address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s
    ) public {
        require(to == msg.sender, "FiatTokenV2: caller must be the payee");
        _authorized(RECEIVE_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce, v, r, s);
    }

    function receiveWithAuthorization(
        address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes calldata sig
    ) external {
        (uint8 v, bytes32 r, bytes32 s) = _split(sig);
        receiveWithAuthorization(from, to, value, validAfter, validBefore, nonce, v, r, s);
    }

    function _split(bytes calldata sig) private pure returns (uint8 v, bytes32 r, bytes32 s) {
        require(sig.length == 65, "ECRecover: invalid signature length");
        (r, s, v) = (bytes32(sig[0:32]), bytes32(sig[32:64]), uint8(sig[64]));
    }

    function _authorized(
        bytes32 kind, address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s
    ) private {
        require(block.timestamp > validAfter, "FiatTokenV2: authorization is not yet valid");
        require(block.timestamp < validBefore, "FiatTokenV2: authorization is expired");
        require(!authorizationState[from][nonce], "FiatTokenV2: authorization is used or canceled");
        _signed(from, keccak256(abi.encode(kind, from, to, value, validAfter, validBefore, nonce)), v, r, s);
        authorizationState[from][nonce] = true;
        emit AuthorizationUsed(from, nonce);
        _move(from, to, value);
    }

    function _signed(address who, bytes32 structHash, uint8 v, bytes32 r, bytes32 s) private view {
        address got = ecrecover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash)), v, r, s);
        require(got != address(0) && got == who, "FiatTokenV2: invalid signature");
    }
}

/// WETH9.
contract SimWrapped {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event Deposit(address indexed dst, uint256 wad);
    event Withdrawal(address indexed src, uint256 wad);

    function init(string calldata n, string calldata s) external {
        (name, symbol) = (n, s);
    }

    receive() external payable {
        deposit();
    }

    function deposit() public payable {
        balanceOf[msg.sender] += msg.value;
        emit Deposit(msg.sender, msg.value);
    }

    function withdraw(uint256 wad) external {
        balanceOf[msg.sender] -= wad;
        (bool ok,) = msg.sender.call{value: wad}("");
        require(ok, "withdraw");
        emit Withdrawal(msg.sender, wad);
    }

    function totalSupply() external view returns (uint256) {
        return address(this).balance;
    }

    function approve(address spender, uint256 wad) external returns (bool) {
        allowance[msg.sender][spender] = wad;
        emit Approval(msg.sender, spender, wad);
        return true;
    }

    function transfer(address to, uint256 wad) external returns (bool) {
        return transferFrom(msg.sender, to, wad);
    }

    function transferFrom(address from, address to, uint256 wad) public returns (bool) {
        if (from != msg.sender && allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= wad;
        balanceOf[from] -= wad;
        balanceOf[to] += wad;
        emit Transfer(from, to, wad);
        return true;
    }
}

interface IERC20 {
    function transfer(address, uint256) external;
    function transferFrom(address, address, uint256) external;
    function mint(address, uint256) external;
}

/// A swap venue that pays what the quote API promised; the quote is in the calldata.
contract SimRouter {
    function swap(address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut, address to) external payable {
        if (tokenIn == address(0)) require(msg.value == amountIn, "value");
        else IERC20(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        IERC20(tokenOut).mint(to, amountOut);
    }

    receive() external payable {}
}

/// Uniswap v3 pool oracle with a constant price and depth.
contract SimPool {
    int24 public tick;
    uint128 public liquidity;

    function set(int24 t, uint128 l) external {
        (tick, liquidity) = (t, l);
    }

    function observe(uint32[] calldata ago) external view returns (int56[] memory ticks, uint160[] memory perLiquidity) {
        (ticks, perLiquidity) = (new int56[](ago.length), new uint160[](ago.length));
        for (uint256 i; i < ago.length; ++i) {
            uint256 at = block.timestamp - ago[i];
            ticks[i] = int56(tick) * int56(int256(at));
            perLiquidity[i] = uint160((at << 128) / liquidity);
        }
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, tick, 0, 1, 1, 0, true);
    }
}

/// Across v4 SpokePool: escrow on the origin, open fill on the destination, refund to the depositor after the deadline.
contract SimSpokePool {
    struct Deposit {
        bytes32 depositor;
        bytes32 recipient;
        bytes32 inputToken;
        bytes32 outputToken;
        uint256 inputAmount;
        uint256 outputAmount;
        uint256 destinationChainId;
        uint32 quoteTimestamp;
        uint32 fillDeadline;
        bytes message;
        bool refunded;
    }

    struct Execution {
        bytes32 updatedRecipient;
        bytes32 updatedMessageHash;
        uint256 updatedOutputAmount;
        uint8 fillType;
    }

    uint256 public numberOfDeposits;
    mapping(uint256 => Deposit) public deposits;
    mapping(bytes32 => bool) public filled;

    event FundsDeposited(
        bytes32 inputToken,
        bytes32 outputToken,
        uint256 inputAmount,
        uint256 outputAmount,
        uint256 indexed destinationChainId,
        uint256 indexed depositId,
        uint32 quoteTimestamp,
        uint32 fillDeadline,
        uint32 exclusivityDeadline,
        bytes32 indexed depositor,
        bytes32 recipient,
        bytes32 exclusiveRelayer,
        bytes message
    );
    event FilledRelay(
        bytes32 inputToken,
        bytes32 outputToken,
        uint256 inputAmount,
        uint256 outputAmount,
        uint256 repaymentChainId,
        uint256 indexed originChainId,
        uint256 indexed depositId,
        uint32 fillDeadline,
        uint32 exclusivityDeadline,
        bytes32 exclusiveRelayer,
        bytes32 indexed relayer,
        bytes32 depositor,
        bytes32 recipient,
        bytes32 messageHash,
        Execution relayExecutionInfo
    );

    function depositQuoteTimeBuffer() external pure returns (uint32) {
        return 3600;
    }

    function fillDeadlineBuffer() external pure returns (uint32) {
        return 21600;
    }

    function getCurrentTime() external view returns (uint256) {
        return block.timestamp;
    }

    function deposit(
        bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount,
        uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter,
        bytes calldata message
    ) public payable {
        require(quoteTimestamp <= block.timestamp && quoteTimestamp + 3600 >= block.timestamp, "InvalidQuoteTimestamp");
        require(fillDeadline >= block.timestamp && fillDeadline <= block.timestamp + 21600, "InvalidFillDeadline");
        IERC20(address(uint160(uint256(inputToken)))).transferFrom(msg.sender, address(this), inputAmount);
        uint256 id = numberOfDeposits++;
        Deposit storage d = deposits[id];
        (d.depositor, d.recipient, d.inputToken, d.outputToken) = (depositor, recipient, inputToken, outputToken);
        (d.inputAmount, d.outputAmount, d.destinationChainId) = (inputAmount, outputAmount, destinationChainId);
        (d.quoteTimestamp, d.fillDeadline, d.message) = (quoteTimestamp, fillDeadline, message);
        _emitDeposit(id, exclusiveRelayer, exclusivityParameter);
    }

    function depositV3(
        address depositor, address recipient, address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount,
        uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter,
        bytes calldata message
    ) external payable {
        deposit(
            _w(depositor), _w(recipient), _w(inputToken), _w(outputToken), inputAmount, outputAmount, destinationChainId,
            _w(exclusiveRelayer), quoteTimestamp, fillDeadline, exclusivityParameter, message
        );
    }

    function _emitDeposit(uint256 id, bytes32 exclusiveRelayer, uint32 exclusivity) private {
        Deposit storage d = deposits[id];
        emit FundsDeposited(
            d.inputToken, d.outputToken, d.inputAmount, d.outputAmount, d.destinationChainId, id, d.quoteTimestamp, d.fillDeadline,
            exclusivity, d.depositor, d.recipient, exclusiveRelayer, d.message
        );
    }

    /// The relayer's fill. Output comes out of thin air: the relayer is repaid outside the simulation.
    function fill(uint256 originChainId, uint256 depositId, Deposit calldata d) external {
        require(block.timestamp <= d.fillDeadline, "ExpiredFillDeadline");
        bytes32 key = keccak256(abi.encode(originChainId, depositId));
        require(!filled[key], "RelayFilled");
        filled[key] = true;
        address to = address(uint160(uint256(d.recipient)));
        address token = address(uint160(uint256(d.outputToken)));
        IERC20(token).mint(address(this), d.outputAmount);
        IERC20(token).transfer(to, d.outputAmount);
        bytes32 h = d.message.length == 0 ? bytes32(0) : keccak256(d.message);
        emit FilledRelay(
            d.inputToken, d.outputToken, d.inputAmount, d.outputAmount, block.chainid, originChainId, depositId, d.fillDeadline, 0,
            bytes32(0), _w(msg.sender), d.depositor, d.recipient, h, Execution(d.recipient, h, d.outputAmount, 0)
        );
        if (d.message.length != 0 && to.code.length != 0) {
            (bool ok, bytes memory why) = to.call(
                abi.encodeWithSignature("handleV3AcrossMessage(address,uint256,address,bytes)", token, d.outputAmount, msg.sender, d.message)
            );
            if (!ok) assembly { revert(add(why, 32), mload(why)) }
        }
    }

    function refund(uint256 id) external {
        Deposit storage d = deposits[id];
        require(block.timestamp > d.fillDeadline && !d.refunded, "refund");
        d.refunded = true;
        IERC20(address(uint160(uint256(d.inputToken)))).transfer(address(uint160(uint256(d.depositor))), d.inputAmount);
    }

    function _w(address a) private pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }
}

/// Circle CCTP v2 TokenMessenger: burns here; the attested message mints at the transmitter of the other side.
contract SimTokenMessenger {
    event DepositForBurn(
        address indexed burnToken,
        uint256 amount,
        address indexed depositor,
        bytes32 mintRecipient,
        uint32 destinationDomain,
        bytes32 destinationTokenMessenger,
        bytes32 destinationCaller,
        uint256 maxFee,
        uint32 indexed minFinalityThreshold,
        bytes hookData
    );

    function depositForBurn(
        uint256 amount, uint32 domain, bytes32 mintRecipient, address burnToken, bytes32 caller, uint256 maxFee, uint32 threshold
    ) external {
        _burn(amount, domain, mintRecipient, burnToken, caller, maxFee, threshold, "");
    }

    function depositForBurnWithHook(
        uint256 amount, uint32 domain, bytes32 mintRecipient, address burnToken, bytes32 caller, uint256 maxFee, uint32 threshold,
        bytes calldata hookData
    ) external {
        _burn(amount, domain, mintRecipient, burnToken, caller, maxFee, threshold, hookData);
    }

    function _burn(
        uint256 amount, uint32 domain, bytes32 mintRecipient, address burnToken, bytes32 caller, uint256 maxFee, uint32 threshold,
        bytes memory hookData
    ) private {
        require(amount != 0 && mintRecipient != bytes32(0) && maxFee < amount, "cctp");
        IERC20(burnToken).transferFrom(msg.sender, address(this), amount);
        SimToken(burnToken).burn(amount);
        emit DepositForBurn(
            burnToken, amount, msg.sender, mintRecipient, domain, bytes32(uint256(uint160(address(this)))), caller, maxFee, threshold, hookData
        );
    }
}

/// Circle CCTP v2 MessageTransmitter: the "attestation" is keccak256(message), so a message nobody signed cannot mint.
contract SimTransmitter {
    address public usdc;
    mapping(bytes32 => uint256) public usedNonces;

    event MessageReceived(
        address indexed caller, uint32 sourceDomain, bytes32 indexed nonce, bytes32 sender, uint32 indexed finalityThresholdExecuted, bytes messageBody
    );
    event MintAndWithdraw(address indexed mintRecipient, uint256 amount, address indexed mintToken, uint256 feeCollected);

    function init(address token) external {
        usdc = token;
    }

    function receiveMessage(bytes calldata m, bytes calldata attestation) external returns (bool) {
        require(attestation.length == 65 && bytes32(attestation[0:32]) == keccak256(m), "Invalid signature");
        bytes32 nonce = bytes32(m[12:44]);
        require(usedNonces[nonce] == 0, "Nonce already used");
        bytes32 caller = bytes32(m[108:140]);
        require(caller == bytes32(0) || caller == bytes32(uint256(uint160(msg.sender))), "Invalid caller for message");
        usedNonces[nonce] = 1;
        bytes calldata body = m[148:];
        require(bytes32(body[196:228]) == 0 || block.number < uint256(bytes32(body[196:228])), "Message expired and must be re-signed");
        address to = address(uint160(uint256(bytes32(body[36:68]))));
        uint256 amount = uint256(bytes32(body[68:100]));
        uint256 fee = uint256(bytes32(body[164:196]));
        IERC20(usdc).mint(to, amount - fee);
        emit MessageReceived(msg.sender, uint32(bytes4(m[4:8])), nonce, bytes32(m[44:76]), uint32(bytes4(m[144:148])), body);
        emit MintAndWithdraw(to, amount - fee, usdc, fee);
        return true;
    }
}

/// The parts of Multicall3 that clients use, at its canonical address.
contract SimMulticall3 {
    struct Call3 {
        address target;
        bool allowFailure;
        bytes callData;
    }

    struct Call {
        address target;
        bytes callData;
    }

    struct Result {
        bool success;
        bytes returnData;
    }

    function aggregate3(Call3[] calldata calls) external payable returns (Result[] memory out) {
        out = new Result[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            (out[i].success, out[i].returnData) = calls[i].target.call(calls[i].callData);
            require(out[i].success || calls[i].allowFailure, "Multicall3: call failed");
        }
    }

    function tryAggregate(bool strict, Call[] calldata calls) external payable returns (Result[] memory out) {
        out = new Result[](calls.length);
        for (uint256 i; i < calls.length; ++i) {
            (out[i].success, out[i].returnData) = calls[i].target.call(calls[i].callData);
            require(out[i].success || !strict, "Multicall3: call failed");
        }
    }

    function getEthBalance(address a) external view returns (uint256) {
        return a.balance;
    }

    function getBlockNumber() external view returns (uint256) {
        return block.number;
    }

    function getCurrentBlockTimestamp() external view returns (uint256) {
        return block.timestamp;
    }

    function getChainId() external view returns (uint256) {
        return block.chainid;
    }
}
