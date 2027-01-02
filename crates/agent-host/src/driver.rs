//! 驱动形态：进程驱动通过所启动进程的标准输入输出通信，宿主驱动在宿主内部运行并按需再启动进程。
//!
//! 本模块只描述驱动的形态和它直接承诺能读取的数据，不包含任何协议连接实现。

/// 驱动的连接在代理启动前就能直接回答的数据。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct DirectReads {
    /// 能直接读取额度或限额。
    pub limits: bool,
    /// 能直接读取已用上下文。
    pub context: bool,
    /// 能直接估算上下文用量。
    pub context_estimates: bool,
}

impl DirectReads {
    /// 什么都不直接读取。
    pub const NONE: Self = Self {
        limits: false,
        context: false,
        context_estimates: false,
    };

    /// 按字段构造。
    pub const fn new(limits: bool, context: bool, context_estimates: bool) -> Self {
        Self {
            limits,
            context,
            context_estimates,
        }
    }
}

/// 驱动的两种形态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DriverKind {
    /// 驱动只与宿主启动的那一个进程的 stdio 通信。
    Process { reads: DirectReads },
    /// 驱动运行在代理宿主内部，需要时自行启动进程（例如每个会话一个命令行进程）。
    Hosted { reads: DirectReads },
}

/// 一个驱动。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Driver {
    kind: DriverKind,
}

impl Driver {
    /// 进程驱动，不直接读取任何数据。
    pub const fn process(reads: DirectReads) -> Self {
        Self {
            kind: DriverKind::Process { reads },
        }
    }

    /// 宿主驱动，不直接读取任何数据。
    pub const fn hosted() -> Self {
        Self {
            kind: DriverKind::Hosted {
                reads: DirectReads::NONE,
            },
        }
    }

    /// 带有直接读取能力的宿主驱动。
    pub const fn hosted_with_reads(reads: DirectReads) -> Self {
        Self {
            kind: DriverKind::Hosted { reads },
        }
    }

    /// 驱动形态。
    pub const fn kind(&self) -> DriverKind {
        self.kind
    }

    /// 是否由宿主内部运行。
    pub const fn is_hosted(&self) -> bool {
        matches!(self.kind, DriverKind::Hosted { .. })
    }

    /// 是否只与所启动进程的 stdio 通信。
    pub const fn is_process(&self) -> bool {
        matches!(self.kind, DriverKind::Process { .. })
    }

    /// 连接在启动前能直接回答的数据。
    pub const fn reads(&self) -> DirectReads {
        match self.kind {
            DriverKind::Process { reads } | DriverKind::Hosted { reads } => reads,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_round_trip() {
        let all = DirectReads::new(true, false, true);
        assert_eq!(Driver::process(all).reads(), all);
        assert_eq!(Driver::hosted_with_reads(all).reads(), all);
        assert_eq!(Driver::hosted().reads(), DirectReads::NONE);
        assert_eq!(
            Driver::process(DirectReads::NONE).reads(),
            DirectReads::NONE
        );
    }

    #[test]
    fn kinds_are_distinct() {
        assert!(Driver::hosted().is_hosted());
        assert!(!Driver::hosted().is_process());
        assert!(Driver::process(DirectReads::NONE).is_process());
        assert!(!Driver::process(DirectReads::NONE).is_hosted());
    }
}
