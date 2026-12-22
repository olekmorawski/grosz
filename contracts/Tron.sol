// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// Test doubles for the simulated Tron chain. Like Sim.sol: no constructor, no immutables, nothing here is safe for real use.

/// USDT on Tron: `transfer` moves the money and returns FALSE; a nonzero allowance can only be changed through zero.
contract TronUsdt {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function init(string calldata n, string calldata s, uint8 d) external {
        (name, symbol, decimals) = (n, s, d);
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "approve from nonzero");
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return false;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 left = allowance[from][msg.sender];
        require(left >= amount, "allowance");
        if (left != type(uint256).max) allowance[from][msg.sender] = left - amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) private {
        require(to != address(0), "zero address");
        require(balanceOf[from] >= amount, "balance");
        unchecked {
            balanceOf[from] -= amount;
        }
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}

interface IMint {
    function mint(address, uint256) external;
}

/// SunSwap V3 SwapRouter, TRX in only: `price` is token base units per sun x 1e18.
contract SimSunSwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    address public wtrx;
    uint256 public price;

    function set(address w, uint256 p) external {
        (wtrx, price) = (w, p);
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        require(block.timestamp <= p.deadline, "Transaction too old");
        require(p.tokenIn == wtrx && msg.value == p.amountIn, "STF");
        out = p.amountIn * price / 1e18;
        require(out >= p.amountOutMinimum, "Too little received");
        IMint(p.tokenOut).mint(p.recipient, out);
    }
}

/// The WTRX/USDT pool as far as clients read it.
contract SimSunSwapPool {
    uint160 public sqrtPriceX96;

    function set(uint160 p) external {
        sqrtPriceX96 = p;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtPriceX96, 0, 0, 1, 1, 0, true);
    }
}

/// A factory the way TVM code writes one: it predicts its EIP-1167 clone with prefix 0x41 and deploys it on first use.
contract SimTronFactory {
    function predict(address implementation, bytes32 salt) public view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0x41), address(this), salt, keccak256(_init(implementation)))))));
    }

    function deployAndCall(address implementation, bytes32 salt, bytes calldata data) external {
        address at = predict(implementation, salt);
        if (at.code.length == 0) {
            bytes memory code = _init(implementation);
            address made;
            assembly {
                made := create2(0, add(code, 32), mload(code), salt)
            }
            require(made == at, "address mismatch");
        }
        (bool ok,) = at.call(data);
        require(ok, "call");
    }

    function _init(address implementation) private pure returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", implementation, hex"5af43d82803e903d91602b57fd5bf3");
    }
}

/// What the clones above do in the test: send everything they hold.
contract SimSweeper {
    function sweep(address token, address to) external {
        (bool ok, bytes memory b) = token.call(abi.encodeWithSignature("balanceOf(address)", address(this)));
        require(ok);
        (ok,) = token.call(abi.encodeWithSignature("transfer(address,uint256)", to, abi.decode(b, (uint256))));
        require(ok);
    }
}
